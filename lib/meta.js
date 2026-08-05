const { Readable } = require('node:stream');

function graphUrl(config, resource) {
  const id = encodeURIComponent(String(resource));
  return `https://graph.facebook.com/${config.metaGraphApiVersion}/${id}`;
}

async function readJson(response) {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

function sanitizeMetaError(data, httpStatus) {
  const error = data && typeof data === 'object' ? data.error : null;
  return {
    http_status: httpStatus,
    code: Number.isFinite(error?.code) ? error.code : undefined,
    subcode: Number.isFinite(error?.error_subcode) ? error.error_subcode : undefined,
    type: typeof error?.type === 'string' ? error.type.slice(0, 100) : undefined,
    message: typeof error?.message === 'string' ? error.message.slice(0, 500) : undefined,
  };
}

function createMetaClient(config, fetchImpl = global.fetch) {
  const authorization = `Bearer ${config.whatsappToken}`;

  return {
    async sendText(to, content) {
      const response = await fetchImpl(`${graphUrl(config, config.phoneNumberId)}/messages`, {
        method: 'POST',
        headers: { Authorization: authorization, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to,
          type: 'text',
          text: { body: content },
        }),
      });
      const data = await readJson(response);
      if (!response.ok) {
        return { accepted: false, error: sanitizeMetaError(data, response.status) };
      }
      const id = data?.messages?.[0]?.id;
      if (!id) throw new Error('Meta accepted the request without a message ID');
      return { accepted: true, id };
    },

    async getMediaMetadata(mediaId) {
      const url = new URL(graphUrl(config, mediaId));
      url.searchParams.set('phone_number_id', config.phoneNumberId);
      let response;
      try {
        response = await fetchImpl(url, { headers: { Authorization: authorization } });
      } catch {
        throw Object.assign(new Error('Unable to query media metadata from Meta'), { status: 502 });
      }
      const data = await readJson(response);
      if (!response.ok || !data?.url) {
        const error = new Error('Media is no longer available from Meta');
        error.status = [404, 410].includes(response.status) ? 410 : 502;
        error.meta = sanitizeMetaError(data, response.status);
        throw error;
      }
      return data;
    },

    async getMediaStream(temporaryUrl) {
      let response;
      try {
        response = await fetchImpl(temporaryUrl, { headers: { Authorization: authorization } });
      } catch {
        throw Object.assign(new Error('Unable to retrieve media from Meta'), { status: 502 });
      }
      if (!response.ok || !response.body) {
        const error = new Error('Media is no longer available from Meta');
        error.status = [404, 410].includes(response.status) ? 410 : 502;
        throw error;
      }
      return {
        headers: response.headers,
        stream: Readable.fromWeb(response.body),
      };
    },
  };
}

module.exports = { createMetaClient, graphUrl, sanitizeMetaError };
