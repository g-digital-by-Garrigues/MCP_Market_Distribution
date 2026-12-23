import { describe, expect, it } from 'vitest';
import { whetherizeBooleanDescription } from '../../../../src/adapters/n8n-adapter/normalize-generated-node.js';

describe('whetherizeBooleanDescription', () => {
  it.each([
    ['Convert non-PDF to PDF before processing', 'Whether to convert non-PDF to PDF before processing'],
    ['Also send this recipient the link over WhatsApp', 'Whether to also send this recipient the link over WhatsApp'],
    ['Require a one-time code for every recipient.', 'Whether to require a one-time code for every recipient.'],
    ['Set to true to stamp the document', 'Whether to stamp the document'],
    ['If true, include the drafts', 'Whether to include the drafts'],
  ])('turns the instruction %j into a sentence', (text, expected) => {
    expect(whetherizeBooleanDescription(text)).toBe(expected);
  });

  it.each([
    'Send `false` to keep the request as a draft. `true` sends it as soon as it is created.',
    'Optional, default false: the evidence files are not embedded. true embeds them.',
    'OPTIONAL. When true, evidences that are not COMPLETED are excluded.',
    'Evidences are created with relevant=true. false leaves this evidence out.',
    'When true, evidences that failed are left out',
  ])('keeps %j whole instead of gluing "Whether to" to it', (text) => {
    expect(whetherizeBooleanDescription(text)).toBe(`Whether to enable this option. ${text}`);
  });

  it('capitalises a text that starts with a value', () => {
    expect(whetherizeBooleanDescription('true embeds the documents.')).toBe(
      'Whether to enable this option. True embeds the documents.',
    );
  });

  it('answers an empty description, and changes nothing the second time', () => {
    expect(whetherizeBooleanDescription(undefined)).toBe('Whether to enable this option');
    for (const text of ['Optional. true embeds the files.', 'Convert to PDF', 'Whether it is final']) {
      const once = whetherizeBooleanDescription(text);
      expect(whetherizeBooleanDescription(once)).toBe(once);
    }
  });
});
