'use strict';

const assert = require('chai').assert;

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

  describe('buildCohortEntryYears', () => {
    it('combines Baseline low_date and Interop focus areas cumulatively',
        () => {
          const webstatusMap = new Map([
            ['old-baseline', {
              feature_id: 'old-baseline',
              baseline: {status: 'widely', low_date: '2017-03-01'},
            }],
            ['newly-2025', {
              feature_id: 'newly-2025',
              baseline: {status: 'newly', low_date: '2025-09-10'},
            }],
            ['both', {
              feature_id: 'both',
              baseline: {status: 'newly', low_date: '2026-02-01'},
            }],
            ['limited-interop', {
              feature_id: 'limited-interop',
              baseline: {status: 'limited'},
            }],
            ['limited-only', {
              feature_id: 'limited-only',
              baseline: {status: 'limited'},
            }],
            ['discouraged-feat', {
              feature_id: 'discouraged-feat',
              baseline: {status: 'widely', low_date: '2020-01-01'},
              discouraged: {according_to: ['https://example.com']},
            }],
            ['future-feat', {
              feature_id: 'future-feat',
              baseline: {status: 'newly', low_date: '2027-01-15'},
            }],
          ]);
          const interopYears = new Map([
            ['both', 2024],
            ['limited-interop', 2026],
            ['discouraged-feat', 2022],
          ]);

          const result = cohorts.buildCohortEntryYears(
              Array.from(webstatusMap.keys()),
              webstatusMap,
              interopYears,
              new Map(),
              2026);

          assert.deepEqual(result, new Map([
            ['old-baseline', 2020],
            ['newly-2025', 2025],
            ['both', 2024],
            ['limited-interop', 2026],
          ]));
        });

    it('resolves renamed feature IDs via redirectMap', () => {
      const webstatusMap = new Map([
        ['grid-lanes', {
          feature_id: 'grid-lanes',
          baseline: {status: 'limited'},
        }],
      ]);
      const interopYears = new Map([['grid-lanes', 2026]]);
      const redirectMap = new Map([['masonry', 'grid-lanes']]);

      const result = cohorts.buildCohortEntryYears(
          ['masonry'], webstatusMap, interopYears, redirectMap, 2026);

      assert.deepEqual(result, new Map([['masonry', 2026]]));
    });
  });

  describe('resolveMovedFeatureId', () => {
    it('follows a same-origin redirect on api.webstatus.dev', async () => {
      const fakeFetch = async () => ({
        status: 301,
        headers: new Map([['location', '/v1/features/grid-lanes']]),
      });

      const target = await cohorts.resolveMovedFeatureId('masonry', fakeFetch);
      assert.equal(target, 'grid-lanes');
    });

    it('rejects cross-origin redirects', async () => {
      const fakeFetch = async () => ({
        status: 301,
        headers: new Map([['location', 'https://evil.example/v1/features/x']]),
      });

      const target = await cohorts.resolveMovedFeatureId('masonry', fakeFetch);
      assert.isNull(target);
    });

    it('rejects invalid feature IDs without fetching', async () => {
      let called = false;
      const fakeFetch = async () => {
        called = true;
        return {status: 200, headers: new Map()};
      };

      const target = await cohorts.resolveMovedFeatureId(
          '../escape', fakeFetch);
      assert.isNull(target);
      assert.isFalse(called);
    });
  });
});
