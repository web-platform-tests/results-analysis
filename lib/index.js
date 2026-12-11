'use strict';

const browserSpecific = require('./browser-specific');
const featureLevelInterop = require('./feature-level-interop');
const interopCsv = require('./interop-csv');
const interopTrackCohorts = require('./interop-track-cohorts');
const resultTrees = require('./result-trees');
const results = require('./results');
const runs = require('./runs');
const twoTrackInterop = require('./two-track-interop');

module.exports = {
  browserSpecific,
  featureLevelInterop,
  interopCsv,
  interopTrackCohorts,
  resultTrees,
  results,
  runs,
  twoTrackInterop,
};
