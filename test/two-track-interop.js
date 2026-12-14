'use strict';

const assert = require('chai').assert;

const twoTrack = require('../lib/two-track-interop');
const {TreeBuilder} = require('./lib/tree-builder');

const PRODUCTS = ['chrome', 'firefox', 'safari'];

function createRuns(browserToTree) {
  return Object.entries(browserToTree).map(
      ([browserName, tree]) => ({browser_name: browserName, tree}));
}

function createFeatureTests(featureToTests) {
  return new Map(Object.entries(featureToTests).map(
      ([feature, tests]) => [feature, new Set(tests)]));
}

describe('two-track-interop.js', () => {
  describe('scoreTestBsf', () => {
    it('scores top-level browser-specific failures', () => {
      assert.deepEqual(
          twoTrack.scoreTestBsf([
            {status: 'PASS'},
            {status: 'FAIL'},
            {status: 'PASS'},
          ]),
          [0, 1, 0]);
      // Two browsers failing is not a browser-specific failure.
      assert.deepEqual(
          twoTrack.scoreTestBsf([
            {status: 'PASS'},
            {status: 'FAIL'},
            {status: 'FAIL'},
          ]),
          [0, 0, 0]);
      // Any neutral status suppresses BSF.
      assert.deepEqual(
          twoTrack.scoreTestBsf([
            {status: 'PASS'},
            {status: 'FAIL'},
            {status: 'SKIP'},
          ]),
          [0, 0, 0]);
    });

    it('normalizes subtest BSFs by unique subtest count', () => {
      const bsf = twoTrack.scoreTestBsf([
        {status: 'OK', subtests: [
          {name: 's1', status: 'PASS'},
          {name: 's2', status: 'FAIL'},
          {name: 's3', status: 'PASS'},
          {name: 's4', status: 'PASS'},
        ]},
        {status: 'OK', subtests: [
          {name: 's1', status: 'FAIL'},
          {name: 's2', status: 'PASS'},
          {name: 's3', status: 'SKIP'},
          {name: 's4', status: 'PASS'},
        ]},
        {status: 'OK', subtests: [
          {name: 's1', status: 'PASS'},
          {name: 's2', status: 'PASS'},
          {name: 's3', status: 'FAIL'},
          // s4 missing in safari -> safari-specific failure.
        ]},
      ]);

      assert.deepEqual(bsf, [0.25, 0.25, 0.25]);
    });

    it('returns zeros when a browser is missing the test', () => {
      assert.deepEqual(
          twoTrack.scoreTestBsf([
            {status: 'PASS'},
            undefined,
            {status: 'PASS'},
          ]),
          [0, 0, 0]);
    });

    it('returns zeros when all browsers share an identical result object',
        () => {
          const shared = {id: 42, status: 'FAIL'};
          assert.deepEqual(
              twoTrack.scoreTestBsf([shared, shared, shared]),
              [0, 0, 0]);
          assert.deepEqual(
              twoTrack.scoreTestBsf([
                {id: 42, status: 'FAIL'},
                {id: 42, status: 'FAIL'},
                {id: 42, status: 'FAIL'},
              ]),
              [0, 0, 0]);
        });

    it('suppresses BSF for OK-with-no-subtests and unknown statuses', () => {
      assert.deepEqual(
          twoTrack.scoreTestBsf([
            {status: 'OK', subtests: []},
            {status: 'OK', subtests: []},
            {status: 'FAIL'},
          ]),
          [0, 0, 0]);
      assert.deepEqual(
          twoTrack.scoreTestBsf([
            {status: 'PASS'},
            {status: 'FAIL'},
            {status: 'UNKNOWN_STATUS'},
          ]),
          [0, 0, 0]);
      assert.deepEqual(
          twoTrack.scoreTestBsf([
            {status: 'OK', subtests: [{name: 's1', status: 'PASS'}]},
            {status: 'OK', subtests: [{name: 's1', status: 'FAIL'}]},
            {status: 'OK', subtests: [{name: 's1', status: 'UNKNOWN_STATUS'}]},
          ]),
          [0, 0, 0]);
    });

    it('suppresses BSF on mixed subtests vs PRECONDITION_FAILED/SKIP/OK',
        () => {
          const passing = {
            status: 'OK',
            subtests: [
              {name: 's1', status: 'PASS'},
              {name: 's2', status: 'PASS'},
            ],
          };
          assert.deepEqual(
              twoTrack.scoreTestBsf([
                passing,
                {...passing},
                {status: 'PRECONDITION_FAILED'},
              ]),
              [0, 0, 0]);
          assert.deepEqual(
              twoTrack.scoreTestBsf([
                passing,
                {...passing},
                {status: 'SKIP'},
              ]),
              [0, 0, 0]);
          assert.deepEqual(
              twoTrack.scoreTestBsf([
                passing,
                {...passing},
                {status: 'OK', subtests: []},
              ]),
              [0, 0, 0]);
        });

    it('charges harness ERROR/TIMEOUT/CRASH against passing subtests', () => {
      assert.deepEqual(
          twoTrack.scoreTestBsf([
            {status: 'OK', subtests: [
              {name: 's1', status: 'PASS'},
              {name: 's2', status: 'PASS'},
            ]},
            {status: 'OK', subtests: [
              {name: 's1', status: 'PASS'},
              {name: 's2', status: 'FAIL'},
            ]},
            {status: 'ERROR'},
          ]),
          [0, 0, 0.5]);
      // Two browsers hitting harness ERROR is not browser-specific.
      assert.deepEqual(
          twoTrack.scoreTestBsf([
            {status: 'OK', subtests: [{name: 's1', status: 'PASS'}]},
            {status: 'ERROR'},
            {status: 'TIMEOUT'},
          ]),
          [0, 0, 0]);
    });
  });

  describe('scoreDateRuns', () => {
    it('scores All Web Features (Pass and BSF) and annual cohorts together',
        () => {
          const runs = createRuns({
            chrome: new TreeBuilder()
                .addTest('css/grid.html', 'PASS')
                .addTest('css/new-feature.tentative.html', 'PASS')
                .addTest('unmapped/other.html', 'PASS')
                .addTest('third_party/test262.html', 'FAIL')
                .build(),
            firefox: new TreeBuilder()
                .addTest('css/grid.html', 'PASS')
                .addTest('css/new-feature.tentative.html', 'FAIL')
                .addTest('unmapped/other.html', 'PASS')
                .addTest('third_party/test262.html', 'PASS')
                .build(),
            safari: new TreeBuilder()
                .addTest('css/grid.html', 'FAIL')
                .addTest('css/new-feature.tentative.html', 'FAIL')
                .addTest('unmapped/other.html', 'PASS')
                .addTest('third_party/test262.html', 'PASS')
                .build(),
          });

          const testToFeatures = twoTrack.invertFeatureTestMap(
              createFeatureTests({
                'grid': ['/css/grid.html'],
                'new-feat': ['/css/new-feature.tentative.html'],
              }));
          // grid entered in 2020; new-feat is not in Interop Track.
          const minCohortYear = new Map([['grid', 2020]]);

          const scored = twoTrack.scoreDateRuns(
              runs, PRODUCTS, testToFeatures, minCohortYear, [2025, 2026]);

          // /third_party is excluded from totalTests (3 WPT tests remain).
          assert.equal(scored.totalTests, 3);

          // All Web Features includes single-browser-passing .tentative tests.
          assert.equal(scored.allPass.features, 2);
          assert.equal(scored.allPass.tests, 2);
          assert.equal(scored.allPass.scores.get('chrome'), 1);
          assert.equal(scored.allPass.scores.get('firefox'), 0.5);
          assert.equal(scored.allPass.scores.get('safari'), 0);
          assert.equal(scored.allPass.interop, 0);

          // Only safari fails css/grid.html alone (1 of 2 features = 0.5).
          assert.equal(scored.allBsf.scores.get('chrome'), 0);
          assert.equal(scored.allBsf.scores.get('firefox'), 0);
          assert.equal(scored.allBsf.scores.get('safari'), 0.5);
          assert.equal(scored.allBsf.totalBsf, 0.5);

          // Both 2025 and 2026 cohorts include grid (entered 2020).
          const c26 = scored.cohorts.get(2026);
          assert.equal(c26.features, 1);
          assert.equal(c26.tests, 1);
          assert.equal(c26.scores.get('chrome'), 1);
          assert.equal(c26.scores.get('firefox'), 1);
          assert.equal(c26.scores.get('safari'), 0);
          assert.equal(c26.interop, 0);
        });

    it('keeps annual cohorts monotonic (2025 subset of 2026)', () => {
      const runs = createRuns({
        chrome: new TreeBuilder()
            .addTest('a.html', 'PASS')
            .addTest('b.html', 'PASS')
            .build(),
        firefox: new TreeBuilder()
            .addTest('a.html', 'PASS')
            .addTest('b.html', 'FAIL')
            .build(),
        safari: new TreeBuilder()
            .addTest('a.html', 'PASS')
            .addTest('b.html', 'FAIL')
            .build(),
      });
      const testToFeatures = twoTrack.invertFeatureTestMap(
          createFeatureTests({'feat-25': ['/a.html'], 'feat-26': ['/b.html']}));
      const minCohortYear = new Map([['feat-25', 2025], ['feat-26', 2026]]);

      const scored = twoTrack.scoreDateRuns(
          runs, PRODUCTS, testToFeatures, minCohortYear, [2025, 2026]);

      assert.equal(scored.cohorts.get(2025).features, 1);
      assert.equal(scored.cohorts.get(2025).interop, 1);
      assert.equal(scored.cohorts.get(2026).features, 2);
      assert.equal(scored.cohorts.get(2026).interop, 0.5);
    });
  });

  describe('CSV formatters', () => {
    const entries = new Map([
      ['2025-12-31', {
        sha: 'aaa',
        manifest: 'projected:merge_pr_57392',
        versions: new Map([
          ['chrome', '145.0'],
          ['firefox', '148.0'],
          ['safari', '234, preview'],
        ]),
        totalTests: 500,
        allPass: {
          scores: new Map([['chrome', 0.9], ['firefox', 0.8], ['safari', 0.7]]),
          interop: 0.65,
          features: 100,
          tests: 400,
        },
        allBsf: {
          scores: new Map(
              [['chrome', 0.05], ['firefox', 0.1], ['safari', 0.15]]),
          totalBsf: 0.3,
          features: 100,
          tests: 400,
        },
        cohorts: new Map([
          [2025, {
            scores: new Map(
                [['chrome', 0.95], ['firefox', 0.9], ['safari', 0.85]]),
            interop: 0.8,
            features: 80,
            tests: 320,
          }],
        ]),
      }],
    ]);

    it('formats All Web Features pass and bsf CSVs as percentages', () => {
      const passCsv = twoTrack.formatAllFeaturesCsv(PRODUCTS, entries, 'pass');
      assert.equal(passCsv,
          'sha,date,manifest,chrome-version,chrome,firefox-version,firefox,' +
          'safari-version,safari,interop,features,tests,total-tests\n' +
          'aaa,2025-12-31,projected:merge_pr_57392,145.0,90.0,148.0,80.0,' +
          '"234, preview",70.0,65.0,100,400,500\n');

      const bsfCsv = twoTrack.formatAllFeaturesCsv(PRODUCTS, entries, 'bsf');
      assert.equal(bsfCsv,
          'sha,date,manifest,chrome-version,chrome,firefox-version,firefox,' +
          'safari-version,safari,total-bsf,features,tests,total-tests\n' +
          'aaa,2025-12-31,projected:merge_pr_57392,145.0,5.0,148.0,10.0,' +
          '"234, preview",15.0,30.0,100,400,500\n');
    });

    it('formats annual cohorts CSV with blank cells outside cohort windows',
        () => {
          const cohortsCsv = twoTrack.formatCohortsCsv(
              PRODUCTS, [2025, 2026], entries);
          assert.equal(cohortsCsv,
              'sha,date,manifest,chrome-version,firefox-version,' +
              'safari-version,total-tests,' +
              'y2025-chrome,y2025-firefox,y2025-safari,y2025-interop,' +
              'y2025-features,y2025-tests,' +
              'y2026-chrome,y2026-firefox,y2026-safari,y2026-interop,' +
              'y2026-features,y2026-tests\n' +
              'aaa,2025-12-31,projected:merge_pr_57392,145.0,148.0,' +
              '"234, preview",500,95.0,90.0,85.0,80.0,80,320,,,,,,\n');
        });
  });
});
