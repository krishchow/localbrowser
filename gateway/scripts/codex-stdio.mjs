// Codex cannot withdraw a form it has shown, so it gets one prompt at a time.
process.argv.push('--one-prompt');
await import('./stdio.mjs');
