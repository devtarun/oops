#!/usr/bin/env node
const args = process.argv.slice(2);
// A program started at login doesn't get our settings, so this one comes as an argument.
if (['__login', '__watch'].includes(args[0]) && args[1]) process.env.OOPS_HOME = args[1];
const { main } = await import('../lib/cli.js');

process.exitCode = await main(args);
