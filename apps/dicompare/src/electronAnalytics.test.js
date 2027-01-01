// @vitest-environment node

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { expect, it } from 'vitest'
import config from '../electron.vite.config'

it('keeps the desktop entry page usable with or without an upstream analytics beacon', () => {
  const html = readFileSync(resolve('index.html'), 'utf8')
  const plugin = config.renderer.plugins.find(entry => entry.name === 'strip-web-analytics')
  const beacon = '<script defer src="https://static.cloudflareinsights.com/beacon.min.js"></script>'
  const withBeacon = html.replace('</head>', beacon + '</head>')

  expect(withBeacon).toContain(beacon)
  expect(plugin.transformIndexHtml(html)).toBe(html)
  expect(plugin.transformIndexHtml(withBeacon)).toBe(html)
})
