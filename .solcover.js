module.exports = {
  skipFiles: ["test/", "fuzz/"],
  istanbulReporter: ["text", "lcov", "json-summary"],
  // The compiler's optimiser stays on so that coverage runs the code that ships.
  configureYulOptimizer: true,
};
