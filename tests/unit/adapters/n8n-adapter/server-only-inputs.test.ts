import { describe, expect, it } from 'vitest';
import { PRODUCT_SERVER_ONLY_INPUTS } from '../../../../src/adapters/n8n-adapter/build-node-spec.js';

// An input of a marked tool that its REST call does not take: the server's tool acts on
// it in its own code, the node cannot, and the backend ignores it. Hugo, 2026-12-15, on
// the "File URL" the nodes of GoCertius and the Suite had published: "quita el campo
// file url".
describe('PRODUCT_SERVER_ONLY_INPUTS (inputs only the server acts on)', () => {
  for (const product of ['gocertius', 'ead-enterprise-suite']) {
    it(`${product}: fileUrl is left out of the two operations that had it, each with its reason`, () => {
      const byOperation = PRODUCT_SERVER_ONLY_INPUTS[product]!;
      expect(Object.keys(byOperation).sort()).toEqual(['evidence_create', 'signature_request_add_document']);
      for (const inputs of Object.values(byOperation)) {
        expect(Object.keys(inputs)).toEqual(['fileUrl']);
        // The reason is a sentence about what the server does, not a label.
        expect(inputs.fileUrl).toMatch(/the server downloads the file/);
        expect(inputs.fileUrl).toMatch(/does not take it/);
      }
    });
  }

  it('is per operation, not per product: a field called fileUrl elsewhere is not touched', () => {
    // Unlike PRODUCT_EXCLUDED_FIELDS (app-only capture fields, wherever they appear),
    // this list names the operation: an input name is only unique within its tool.
    for (const byOperation of Object.values(PRODUCT_SERVER_ONLY_INPUTS)) {
      for (const inputs of Object.values(byOperation)) expect(Object.keys(inputs).length).toBeGreaterThan(0);
    }
  });

  it('ead-factory has none: none of its marked tools takes an input of its own', () => {
    expect(PRODUCT_SERVER_ONLY_INPUTS['ead-factory']).toBeUndefined();
  });
});
