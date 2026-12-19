import { describe, expect, it, vi } from 'vitest';
import { generatePrintReportHtml } from './printReportGenerator';
import { fetchExternalSchema } from './externalSchemaFetch';

describe('printReportGenerator security', () => {
  it('escapes raw HTML, unsafe link schemes, and compliance status messages with report CSP', async () => {
    const html = await generatePrintReportHtml({
      selectedItem: {
        id: 'item-1',
        source: 'data',
        dataUsageMode: 'validation-subject',
        attachedSchema: { schemaId: 'demo', acquisitionIndex: 0 },
        acquisition: {
          protocolName: 'T1w',
          detailed_description: '<script>alert(1)</script>[click](javascript:alert(2))',
          acquisitionFields: [
            { tag: '(0008,103E)', name: 'SeriesDescription', keyword: 'SeriesDescription', value: 'T1' },
          ],
          series: [],
          validationFunctions: [],
        },
      } as any,
      loadedSchemaAcquisition: {
        protocolName: 'T1w',
        detailed_description: '<img src=x onerror=alert(3)> [ok](https://neurodesk.org)',
        acquisitionFields: [
          { tag: '(0008,103E)', name: 'SeriesDescription', keyword: 'SeriesDescription', value: 'T1' },
        ],
        series: [],
        validationFunctions: [],
      } as any,
      complianceResults: [
        {
          fieldPath: '(0008,103E)',
          fieldName: 'SeriesDescription',
          status: 'fail',
          actualValue: '<b>bad</b>',
          message: '<svg onload=alert(4)>Mismatch',
          validationType: 'field',
        } as any,
      ],
      schemaMetadata: { name: 'Demo', description: '<script>alert(5)</script>\n\n[click](javascript:alert(2)) and [ok](https://neurodesk.org)' } as any,
    });

    expect(html).toContain('http-equiv="Content-Security-Policy"');
    expect(html).not.toContain('<script>alert(');
    expect(html).not.toContain('<img src=x onerror=');
    expect(html).not.toContain('<svg onload=');
    expect(html).not.toContain('javascript:alert(');
    expect(html).toContain('&lt;svg onload=alert(4)&gt;Mismatch');
    expect(html).toContain('href="https://neurodesk.org"');
  });
});

describe('fetchExternalSchema security', () => {
  it('rejects non-HTTPS external URLs and omits credentials on HTTPS fetches', async () => {
    await expect(fetchExternalSchema('javascript:alert(1)')).rejects.toThrow(/https:/);
    await expect(fetchExternalSchema('http://example.com/schema.json')).rejects.toThrow(/https:/);

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      text: async () => '{"acquisitions":{}}',
    });
    vi.stubGlobal('fetch', fetchMock);
    try {
      await fetchExternalSchema('https://example.org/schema.json');
      expect(fetchMock).toHaveBeenCalledWith('https://example.org/schema.json', expect.objectContaining({
        credentials: 'omit',
      }));
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
