#!/usr/bin/env node
import { CliError } from './context';
import { buildProgram } from './program';

buildProgram()
  .parseAsync(process.argv)
  .catch((error: unknown) => {
    if (error instanceof CliError) {
      console.error(`✖ ${error.message}`);
    } else {
      console.error(error);
    }
    process.exitCode = 1;
  });
