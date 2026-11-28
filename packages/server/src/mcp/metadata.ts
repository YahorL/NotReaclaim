import type { McpConfig } from '../config.js';

/** RFC 9728 protected-resource metadata. Every URL comes from MCP_PUBLIC_URL, never the request Host. */
export function protectedResourceMetadata(config: McpConfig) {
  return {
    resource: config.resource,
    authorization_servers: [config.publicUrl],
    bearer_methods_supported: ['header'],
  };
}

/**
 * RFC 8414 authorization-server metadata. Clients are CIMD documents, so there is no
 * `registration_endpoint`; `/oauth/revoke` is not built, so there is no `revocation_endpoint`.
 */
export function authorizationServerMetadata(config: McpConfig) {
  return {
    issuer: config.publicUrl,
    authorization_endpoint: `${config.publicUrl}/oauth/authorize`,
    token_endpoint: `${config.publicUrl}/oauth/token`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    client_id_metadata_document_supported: true,
  };
}
