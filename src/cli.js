#!/usr/bin/env node
'use strict';

// Run an ALUA scenario file and print the analysis report as JSON.
// Usage: node src/cli.js scenarios/switchover.json

const { readFileSync } = require('node:fs');
const { AluaSimulator } = require('./alua');

function main(argv) {
  const file = argv[2];
  if (!file) {
    console.error('usage: node src/cli.js <scenario.json>');
    process.exitCode = 2;
    return;
  }
  const scenario = JSON.parse(readFileSync(file, 'utf8'));
  const sim = new AluaSimulator(scenario.config ?? scenario);
  const report = sim.run(scenario.events ?? []);
  console.log(JSON.stringify(report, null, 2));
}

main(process.argv);
