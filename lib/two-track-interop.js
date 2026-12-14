'use strict';

/**
 * Scores WPT runs for the Two-Track Feature Interop model and formats the
 * resulting aggregate CSVs:
 *   1. Interop Track: annual overlapping Baseline + Interop cohorts (Pass %).
 *   2. All Web Features (Pass %): every test with an official WEB_FEATURES
 *      mapping, weighted equally per feature.
 *   3. All Web Features (BSF %): feature-normalized browser-specific failures
 *      across all mapped WEB_FEATURES.
 *
 * Unlike lib/feature-level-interop.js, all official WEB_FEATURES mappings are
 * scored directly without excluding single-browser-passing or .tentative tests.
 */

const {csvField, formatScore} = require('./interop-csv');
const resultTrees = require('./result-trees');

// Cache per-blob pass scores and per-tuple BSF scores across dates, since
// lib/results.js deduplicates identical git blobs with unique integer IDs.
const passScoreCache = new Map();
const bsfScoreCache = new Map();

// Inverts |featureTestMap| (Map<featureId, Set<testPath>>) to
// Map<testPath, string[]> so a single walk over the run trees scores every
// test and counts total WPT tests in one pass.
function invertFeatureTestMap(featureTestMap) {
  const testToFeatures = new Map();
  for (const [featureId, tests] of featureTestMap) {
    for (const testPath of tests) {
      let list = testToFeatures.get(testPath);
      if (!list) {
        list = [];
        testToFeatures.set(testPath, list);
      }
      list.push(featureId);
    }
  }
  return testToFeatures;
}

// Scores a single test result as a pass fraction in [0, 1]. Returns 0 if the
// browser has no result or reports an unknown status (logging a warning rather
// than aborting the whole historical build).
function scoreTestPass(result, fullPath) {
  if (!result) {
    return 0;
  }
  if (result.id !== undefined && passScoreCache.has(result.id)) {
    return passScoreCache.get(result.id);
  }
  let score = 0;
  try {
    score = resultTrees.scoreTestResults(result);
  } catch (e) {
    console.warn(`Warning: ${e.message} (test: ${fullPath})`);
    score = 0;
  }
  if (result.id !== undefined) {
    passScoreCache.set(result.id, score);
  }
  return score;
}

// Scores browser-specific failures for one test across |results| (aligned to
// |products|). Matches lib/browser-specific.js for missing tests, duplicate
// subtests, and neutral statuses (PRECONDITION_FAILED/SKIP), except that when
// some browsers run subtests and another browser hits a top-level harness
// failure (ERROR/TIMEOUT/CRASH/FAIL) with no subtests, that browser is still
// charged for each subtest the other browsers pass (rather than scoring 0).
function scoreTestBsf(results) {
  const n = results.length;
  const zeros = new Array(n).fill(0);
  if (n < 2 || results.some(r => !r)) {
    return zeros;
  }
  // Identical result objects (or git blob IDs) across all browsers can never
  // produce a browser-specific failure; skip key-building and caching.
  const first = results[0];
  if (results.every(
      r => r === first || (r.id !== undefined && r.id === first.id))) {
    return zeros;
  }
  const hasIds = results.every(r => r.id !== undefined);
  const cacheKey = hasIds ? results.map(r => r.id).join('-') : null;
  if (cacheKey && bsfScoreCache.has(cacheKey)) {
    return bsfScoreCache.get(cacheKey);
  }

  const bsf = new Array(n).fill(0);
  const hasSubtests = results.some(r => r.subtests && r.subtests.length > 0);
  if (!hasSubtests) {
    let failedIdx = -1;
    let failedCount = 0;
    for (let i = 0; i < n; i++) {
      const status = results[i].status;
      if (resultTrees.TEST_FAIL_STATUSES.includes(status)) {
        failedIdx = i;
        failedCount += 1;
      } else if (!resultTrees.TEST_PASS_STATUSES.includes(status)) {
        // Neutral (PRECONDITION_FAILED, SKIP, ''), OK with 0 subtests, or
        // unknown status: cannot be a browser-specific failure.
        if (cacheKey) {
          bsfScoreCache.set(cacheKey, bsf);
        }
        return bsf;
      }
    }
    if (failedCount === 1) {
      bsf[failedIdx] = 1;
    }
    if (cacheKey) {
      bsfScoreCache.set(cacheKey, bsf);
    }
    return bsf;
  }

  // In a mixed test (some browsers ran subtests, others did not), only allow
  // top-level harness failures (ERROR/TIMEOUT/CRASH/FAIL) to be charged
  // against passing subtests. Neutral (PRECONDITION_FAILED/SKIP), OK with 0
  // subtests, or unknown top-level statuses suppress BSF.
  for (const r of results) {
    if (!r.subtests || r.subtests.length === 0) {
      if (!resultTrees.TEST_FAIL_STATUSES.includes(r.status)) {
        if (cacheKey) {
          bsfScoreCache.set(cacheKey, bsf);
        }
        return bsf;
      }
    }
  }

  const names = new Set();
  const maps = results.map(r => {
    const m = new Map();
    for (const subtest of r.subtests || []) {
      if (!m.has(subtest.name)) {
        m.set(subtest.name, subtest.status);
        names.add(subtest.name);
      }
    }
    return m;
  });
  if (names.size === 0) {
    if (cacheKey) {
      bsfScoreCache.set(cacheKey, bsf);
    }
    return bsf;
  }

  for (const name of names) {
    let failedIdx = -1;
    let failedCount = 0;
    let neutral = false;
    for (let i = 0; i < n; i++) {
      const status = maps[i].get(name);
      if (status === undefined ||
          resultTrees.SUBTEST_FAIL_STATUSES.includes(status)) {
        failedIdx = i;
        failedCount += 1;
      } else if (!resultTrees.SUBTEST_PASS_STATUSES.includes(status)) {
        // Neutral (PRECONDITION_FAILED, SKIP) or unknown status suppresses BSF.
        neutral = true;
        break;
      }
    }
    if (!neutral && failedCount === 1) {
      bsf[failedIdx] += 1 / names.size;
    }
  }

  if (cacheKey) {
    bsfScoreCache.set(cacheKey, bsf);
  }
  return bsf;
}

function addFeatureScore(accMap, featureId, passScores, minPass, bsfScores) {
  let acc = accMap.get(featureId);
  if (!acc) {
    acc = {
      pass: new Array(passScores.length).fill(0),
      interop: 0,
      bsf: bsfScores ? new Array(bsfScores.length).fill(0) : null,
      count: 0,
    };
    accMap.set(featureId, acc);
  }
  for (let i = 0; i < passScores.length; i++) {
    acc.pass[i] += passScores[i];
  }
  acc.interop += minPass;
  if (bsfScores && acc.bsf) {
    for (let i = 0; i < bsfScores.length; i++) {
      acc.bsf[i] += bsfScores[i];
    }
  }
  acc.count += 1;
}

function walkTrees(trees, currentPath, testToFeatures, minCohortYear,
    windowYears, allAccs, cohortAccs, counts) {
  // Exclude /third_party (e.g. Test262) so totalTests reflects WPT coverage.
  if (currentPath === '/third_party') {
    return;
  }

  const testNames = new Set();
  const dirNames = new Set();
  for (const tree of trees) {
    if (!tree) {
      continue;
    }
    if (tree.tests) {
      for (const name of Object.keys(tree.tests)) {
        testNames.add(name);
      }
    }
    if (tree.trees) {
      for (const dir of Object.keys(tree.trees)) {
        dirNames.add(dir);
      }
    }
  }

  for (const name of testNames) {
    const results = trees.map(t => (t && t.tests ? t.tests[name] : undefined));
    if (results.every(r => !r)) {
      continue;
    }
    counts.total += 1;
    const fullPath = `${currentPath}/${name}`;
    const features = testToFeatures.get(fullPath);
    if (!features || features.length === 0) {
      continue;
    }
    counts.all += 1;

    const passScores = results.map(r => scoreTestPass(r, fullPath));
    let minPass = 1;
    for (const score of passScores) {
      if (score < minPass) {
        minPass = score;
      }
    }
    const bsfScores = scoreTestBsf(results);

    let minTestEntryYear = Infinity;
    for (const fid of features) {
      addFeatureScore(allAccs, fid, passScores, minPass, bsfScores);
      const entryYear = minCohortYear.get(fid);
      if (entryYear !== undefined) {
        if (entryYear < minTestEntryYear) {
          minTestEntryYear = entryYear;
        }
        for (const y of windowYears) {
          if (entryYear <= y) {
            addFeatureScore(cohortAccs.get(y), fid, passScores, minPass, null);
          }
        }
      }
    }
    if (minTestEntryYear !== Infinity) {
      for (const y of windowYears) {
        if (minTestEntryYear <= y) {
          counts.byYear.set(y, (counts.byYear.get(y) || 0) + 1);
        }
      }
    }
  }

  for (const dir of dirNames) {
    const subtrees = trees.map(t => (t && t.trees ? t.trees[dir] : undefined));
    walkTrees(
        subtrees,
        `${currentPath}/${dir}`,
        testToFeatures,
        minCohortYear,
        windowYears,
        allAccs,
        cohortAccs,
        counts);
  }
}

function summarizePass(accMap, products, tests) {
  if (accMap.size === 0) {
    return null;
  }
  const totals = new Array(products.length).fill(0);
  let interopTotal = 0;
  for (const acc of accMap.values()) {
    for (let i = 0; i < products.length; i++) {
      totals[i] += acc.pass[i] / acc.count;
    }
    interopTotal += acc.interop / acc.count;
  }
  const scores = new Map();
  for (let i = 0; i < products.length; i++) {
    scores.set(products[i], totals[i] / accMap.size);
  }
  return {
    scores,
    interop: interopTotal / accMap.size,
    features: accMap.size,
    tests,
  };
}

function summarizeBsf(accMap, products, tests) {
  if (accMap.size === 0) {
    return null;
  }
  const totals = new Array(products.length).fill(0);
  for (const acc of accMap.values()) {
    for (let i = 0; i < products.length; i++) {
      totals[i] += acc.bsf[i] / acc.count;
    }
  }
  const scores = new Map();
  let totalBsf = 0;
  for (let i = 0; i < products.length; i++) {
    const avg = totals[i] / accMap.size;
    scores.set(products[i], avg);
    totalBsf += avg;
  }
  return {
    scores,
    totalBsf,
    features: accMap.size,
    tests,
  };
}

// Scores one date's aligned |runs| for |products| across All Web Features
// (Pass % and BSF %) and each active/overlapping cohort year in |windowYears|.
// Returns undefined if no mapped features were scored.
function scoreDateRuns(runs, products, testToFeatures, minCohortYear,
    windowYears) {
  const runByProduct = new Map(runs.map(r => [r.browser_name, r]));
  const trees = products.map(product => {
    const run = runByProduct.get(product);
    if (!run || !run.tree) {
      throw new Error(`Missing run tree for product '${product}'`);
    }
    return run.tree;
  });

  const allAccs = new Map();
  const cohortAccs = new Map(windowYears.map(y => [y, new Map()]));
  const counts = {total: 0, all: 0, byYear: new Map()};
  walkTrees(
      trees, '', testToFeatures, minCohortYear, windowYears,
      allAccs, cohortAccs, counts);

  const allPass = summarizePass(allAccs, products, counts.all);
  if (!allPass) {
    return undefined;
  }
  const allBsf = summarizeBsf(allAccs, products, counts.all);
  const cohorts = new Map();
  for (const y of windowYears) {
    const summary = summarizePass(
        cohortAccs.get(y), products, counts.byYear.get(y) || 0);
    if (summary) {
      cohorts.set(y, summary);
    }
  }

  return {
    totalTests: counts.total,
    allPass,
    allBsf,
    cohorts,
  };
}

// Formats an All Web Features CSV ('pass' or 'bsf') with percentages in
// [0.0, 100.0] (1 decimal), matching lib/interop-csv.js.
function formatAllFeaturesCsv(products, dateToEntries, metric) {
  const summaryCol = metric === 'bsf' ? 'total-bsf' : 'interop';
  const header = ['sha', 'date', 'manifest'];
  for (const product of products) {
    header.push(`${product}-version`, product);
  }
  header.push(summaryCol, 'features', 'tests', 'total-tests');

  let csv = header.join(',') + '\n';
  for (const [date, entry] of dateToEntries) {
    const scored = metric === 'bsf' ? entry.allBsf : entry.allPass;
    const row = [
      csvField(entry.sha),
      csvField(date),
      csvField(entry.manifest),
    ];
    for (const product of products) {
      row.push(csvField(entry.versions.get(product)));
      row.push(formatScore(scored.scores.get(product)));
    }
    const summaryVal = metric === 'bsf' ? scored.totalBsf : scored.interop;
    row.push(
        formatScore(summaryVal),
        scored.features,
        scored.tests,
        entry.totalTests);
    csv += row.join(',') + '\n';
  }
  return csv;
}

// Formats the annual overlapping Interop Track cohorts CSV with percentages in
// [0.0, 100.0] (1 decimal).
function formatCohortsCsv(products, cohortYears, dateToEntries) {
  const header = ['sha', 'date', 'manifest'];
  for (const product of products) {
    header.push(`${product}-version`);
  }
  header.push('total-tests');
  for (const y of cohortYears) {
    for (const product of products) {
      header.push(`y${y}-${product}`);
    }
    header.push(`y${y}-interop`, `y${y}-features`, `y${y}-tests`);
  }

  const colsPerCohort = products.length + 3;
  let csv = header.join(',') + '\n';
  for (const [date, entry] of dateToEntries) {
    const row = [
      csvField(entry.sha),
      csvField(date),
      csvField(entry.manifest),
    ];
    for (const product of products) {
      row.push(csvField(entry.versions.get(product)));
    }
    row.push(entry.totalTests);
    for (const y of cohortYears) {
      const cohort = entry.cohorts.get(y);
      if (!cohort) {
        for (let i = 0; i < colsPerCohort; i++) {
          row.push('');
        }
      } else {
        for (const product of products) {
          row.push(formatScore(cohort.scores.get(product)));
        }
        row.push(formatScore(cohort.interop), cohort.features, cohort.tests);
      }
    }
    csv += row.join(',') + '\n';
  }
  return csv;
}

module.exports = {
  formatAllFeaturesCsv,
  formatCohortsCsv,
  invertFeatureTestMap,
  scoreDateRuns,
  scoreTestBsf,
  scoreTestPass,
};
