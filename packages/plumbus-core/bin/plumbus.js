#!/usr/bin/env node
import { existsSync } from "node:fs";
import { isPlumbusProjectRoot } from "../dist/cli/project-root.js";
import { ErrorHints } from "../dist/errors/hints.js";

// Auto-load .env only inside a recognized Plumbus project (H1)
if (existsSync(".env")) {
    if (isPlumbusProjectRoot()) {
        process.loadEnvFile(".env");
    } else {
        console.warn(`[plumbus] ${ErrorHints.envNotLoaded}`);
    }
}

const program = process.argv[2] === 'voice' && process.argv[3] === 'worker'
    ? (await import('../dist/cli/voice-cli.js')).createVoiceCli()
    : (await import('../dist/cli/cli.js')).createCli();
await program.parseAsync(process.argv, { from: 'node' });
