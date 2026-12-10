// 照片文件存储层。目前存在 Workers KV（免费，不用绑卡，总量 1GB，每天约 1000 次写入）。
// 以后要换 R2：只改这个文件，把 env.PHOTOS 换成 R2 bucket 的 put/get/delete 即可。

export const MAX_BLOB_BYTES = 24 * 1024 * 1024; // KV 单个值上限 25MB

export async function putBlob(env, key, data, mime) {
  await env.PHOTOS.put(key, data, { metadata: { mime: mime || 'application/octet-stream' } });
}

// 返回 { body: ReadableStream, mime } 或 null
export async function getBlob(env, key) {
  if (!key) return null;
  const { value, metadata } = await env.PHOTOS.getWithMetadata(key, { type: 'stream' });
  if (!value) return null;
  return { body: value, mime: (metadata && metadata.mime) || 'application/octet-stream' };
}

export async function deleteBlob(env, key) {
  if (key) await env.PHOTOS.delete(key);
}
