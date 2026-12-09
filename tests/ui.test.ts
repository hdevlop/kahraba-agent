import { expect, it } from 'bun:test';

// The agent serves the window's page from an HTML import. When something it links does not
// bundle (an absolute path, a missing file), the page is served empty, with no error: build it
// here to catch that.
it('bundles the window page with everything it links', async () => {
  const result = await Bun.build({ entrypoints: ['src/desktop/ui/index.html'], throw: false });
  expect(result.logs.filter((log) => log.level === 'error').map((log) => log.message)).toEqual([]);
  expect(result.success).toBe(true);
  const html = await result.outputs.find((output) => output.path.endsWith('.html'))!.text();
  expect(html).toContain('<title>Kahraba Agent</title>');
  expect(result.outputs.some((output) => output.path.endsWith('.png'))).toBe(true);
  expect(result.outputs.some((output) => output.path.endsWith('.woff2'))).toBe(true);
});
