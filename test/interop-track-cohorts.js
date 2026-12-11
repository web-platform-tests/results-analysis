'use strict';

const assert = require('chai').assert;
const fs = require('fs');
const os = require('os');
const path = require('path');

const cohorts = require('../lib/interop-track-cohorts');

describe('interop-track-cohorts.js', () => {
  describe('cohortYearsThrough', () => {
    it('returns all cohort years from 2020 through maxYear', () => {
      assert.deepEqual(
          cohorts.cohortYearsThrough(2023), [2020, 2021, 2022, 2023]);
    });

    it('clamps below 2020 to [2020]', () => {
      assert.deepEqual(cohorts.cohortYearsThrough(2018), [2020]);
    });
  });

  describe('isDateInCohortWindow', () => {
    it('includes pre-2020 through end of 2021 for earliest cohort 2020', () => {
      assert.isTrue(cohorts.isDateInCohortWindow('2018-08-07', 2020));
      assert.isTrue(cohorts.isDateInCohortWindow('2020-06-01', 2020));
      assert.isTrue(cohorts.isDateInCohortWindow('2021-12-31', 2020));
      assert.isFalse(cohorts.isDateInCohortWindow('2022-01-01', 2020));
    });

    it('spans year Y and 12 months of overlap into Y+1 for Y > 2020', () => {
      assert.isFalse(cohorts.isDateInCohortWindow('2024-12-31', 2025));
      assert.isTrue(cohorts.isDateInCohortWindow('2025-01-01', 2025));
      assert.isTrue(cohorts.isDateInCohortWindow('2026-12-31', 2025));
      assert.isFalse(cohorts.isDateInCohortWindow('2027-01-01', 2025));
    });
  });

  describe('parseInteropMappings', () => {
    it('picks the earliest year for each feature and skips invalid ones',
        () => {
          const parsed = cohorts.parseInteropMappings({
            'grid': [{year: 2024, label: 'a'}, {year: 2022, label: 'b'}],
            'popover': [{year: 2025, label: 'c'}],
            'broken': [{year: 'nope'}],
            'not-array': 123,
          });

          assert.deepEqual(
              parsed, new Map([['grid', 2022], ['popover', 2025]]));
        });
  });

  describe('parseWebFeaturesData', () => {
    it('separates feature entries and moved redirects', () => {
      const parsed = cohorts.parseWebFeaturesData({
        features: {
          'grid-lanes': {kind: 'feature', status: {baseline: false}},
          'masonry': {kind: 'moved', redirect_target: 'grid-lanes'},
          'old-split': {kind: 'split', redirect_targets: ['a', 'b']},
        },
      });

      assert.isTrue(parsed.features.has('grid-lanes'));
      assert.isFalse(parsed.features.has('masonry'));
      assert.isFalse(parsed.features.has('old-split'));
      assert.equal(parsed.redirects.get('masonry'), 'grid-lanes');
    });
  });

  describe('buildCohortEntryYears', () => {
    it('combines Baseline low_date and Interop focus areas cumulatively',
        () => {
          const webFeatures = cohorts.parseWebFeaturesData({
            features: {
              'old-baseline': {
                kind: 'feature',
                status: {baseline: 'high', baseline_low_date: '2017-03-01'},
              },
              'approx-date': {
                kind: 'feature',
                status: {baseline: 'high', baseline_low_date: '≤2020-03-24'},
              },
              'newly-2025': {
                kind: 'feature',
                status: {baseline: 'low', baseline_low_date: '2025-09-10'},
              },
              'both': {
                kind: 'feature',
                status: {baseline: 'low', baseline_low_date: '2026-02-01'},
              },
              'limited-interop': {
                kind: 'feature',
                status: {baseline: false},
              },
              'limited-only': {
                kind: 'feature',
                status: {baseline: false},
              },
              'discouraged-feat': {
                kind: 'feature',
                status: {baseline: 'high', baseline_low_date: '2020-01-01'},
                discouraged: {according_to: ['https://example.com']},
              },
              'future-feat': {
                kind: 'feature',
                status: {baseline: 'low', baseline_low_date: '2027-01-15'},
              },
            },
          });
          const interopYears = new Map([
            ['both', 2024],
            ['limited-interop', 2026],
            ['discouraged-feat', 2022],
          ]);

          const result = cohorts.buildCohortEntryYears(
              Array.from(webFeatures.features.keys()),
              webFeatures,
              interopYears,
              2026);

          assert.deepEqual(result, new Map([
            ['old-baseline', 2020],
            ['approx-date', 2020],
            ['newly-2025', 2025],
            ['both', 2024],
            ['limited-interop', 2026],
          ]));
        });

    it('resolves renamed feature IDs via moved redirects in data.json', () => {
      const webFeatures = cohorts.parseWebFeaturesData({
        features: {
          'grid-lanes': {kind: 'feature', status: {baseline: false}},
          'masonry': {kind: 'moved', redirect_target: 'grid-lanes'},
        },
      });
      const interopYears = new Map([['grid-lanes', 2026]]);

      const result = cohorts.buildCohortEntryYears(
          ['masonry'], webFeatures, interopYears, 2026);

      assert.deepEqual(result, new Map([['masonry', 2026]]));
    });
  });

  describe('fetchJsonWithCacheFallback', () => {
    let tmpDir;

    beforeEach(async () => {
      tmpDir = await fs.promises.mkdtemp(
          path.join(os.tmpdir(), 'interop-cohorts-'));
    });

    afterEach(async () => {
      await fs.promises.rm(tmpDir, {recursive: true, force: true});
    });

    it('writes fresh JSON to cache and falls back to cache on transient error',
        async () => {
          const cacheFile = path.join(tmpDir, 'web-features-data.json');
          const okFetch = async () => ({
            ok: true,
            status: 200,
            text: async () => JSON.stringify({features: {grid: {}}}),
          });

          const fresh = await cohorts.fetchJsonWithCacheFallback(
              'https://example.test/data.json', cacheFile, okFetch);
          assert.deepEqual(fresh, {features: {grid: {}}});

          const failingFetch = async () => ({ok: false, status: 503});
          const fallback = await cohorts.fetchJsonWithCacheFallback(
              'https://example.test/data.json', cacheFile, failingFetch);
          assert.deepEqual(fallback, {features: {grid: {}}});
        });

    it('throws when fetch fails and no cached file exists', async () => {
      const cacheFile = path.join(tmpDir, 'missing.json');
      const failingFetch = async () => ({ok: false, status: 500});
      let threw = false;
      try {
        await cohorts.fetchJsonWithCacheFallback(
            'https://example.test/data.json', cacheFile, failingFetch);
      } catch (e) {
        threw = true;
      }
      assert.isTrue(threw);
    });
  });
});
