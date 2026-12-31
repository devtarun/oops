#!/usr/bin/env node
const args = process.argv.slice(2);
// Windows can't pass settings to a program it starts at login, so this one comes as an argument.
if (args[0] === '__login' && args[1]) process.env.OOPS_HOME = args[1];
const { main } = await import('../lib/cli.js');

process.exitCode = await main(args);
