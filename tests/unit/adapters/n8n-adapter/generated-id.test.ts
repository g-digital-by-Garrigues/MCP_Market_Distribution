import { describe, expect, it } from 'vitest';
import { nodeGeneratesId } from '../../../../src/adapters/n8n-adapter/build-node-spec.js';

describe('nodeGeneratesId (which operations may leave their ID empty)', () => {
  it.each([
    ['evidence_create', '/evidences', true],
    ['notification_receiver_add', '/notification-requests/{notificationRequestId}/receivers', true],
    // Ends in _create, but the ID in its URL is the one of an evidence that exists.
    ['evidence_upload_url_create', '/evidences/{id}/upload-url', false],
    ['evidence_get', '/evidences/{id}', false],
    ['dossier_group_certify', '/dossiers/certify', false],
  ])('%s: %s → %s', (operation, urlTemplate, expected) => {
    expect(nodeGeneratesId(operation, urlTemplate)).toBe(expected);
  });
});
