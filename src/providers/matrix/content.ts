import { MessagingAttachmentError, type MessagingAttachment } from '../../ports/messaging.ts';
import { matrixMediaMaxBytes } from './api.ts';

export function matrixRelation(content: Record<string, unknown>) {
  const value = content['m.relates_to'];
  if (typeof value !== 'object' || value === null) return undefined;
  const relation = value as {
    rel_type?: unknown;
    event_id?: unknown;
    key?: unknown;
    'm.in_reply_to'?: unknown;
  };
  const nested = relation['m.in_reply_to'];
  const reply =
    typeof nested === 'object' && nested !== null ? (nested as { event_id?: unknown }) : undefined;
  const relType = typeof relation.rel_type === 'string' ? relation.rel_type : undefined;
  const eventId = typeof relation.event_id === 'string' ? relation.event_id : undefined;
  return {
    relType,
    eventId,
    key: typeof relation.key === 'string' ? relation.key : undefined,
    replyToEventId:
      typeof reply?.event_id === 'string'
        ? reply.event_id
        : relType === 'm.in_reply_to'
          ? eventId
          : undefined,
  };
}

function stripQuote(body: string) {
  const lines = body.split('\n');
  let index = 0;
  while (index < lines.length && lines[index]!.startsWith('>')) index++;
  while (index < lines.length && lines[index]!.trim() === '') index++;
  return index ? lines.slice(index).join('\n').trim() : body.trim();
}

export function matrixText(content: Record<string, unknown>) {
  const body = typeof content.body === 'string' ? content.body : '';
  if (!body) return '';
  return matrixRelation(content)?.replyToEventId ? stripQuote(body) : body;
}

export function matrixAttachments(
  content: Record<string, unknown>,
  download: (mxc: string, signal?: AbortSignal) => Promise<Uint8Array>,
): MessagingAttachment[] {
  const url = typeof content.url === 'string' ? content.url : undefined;
  const msgtype = typeof content.msgtype === 'string' ? content.msgtype : '';
  if (!url || !['m.image', 'm.file', 'm.audio', 'm.video'].includes(msgtype)) return [];
  const info = typeof content.info === 'object' && content.info !== null ? (content.info as Record<string, unknown>) : {};
  const size = typeof info.size === 'number' ? info.size : 0;
  const mimeType = typeof info.mimetype === 'string' ? info.mimetype.slice(0, 200) : fallbackMime(msgtype);
  const filename = typeof content.filename === 'string' ? content.filename.slice(0, 255) : undefined;
  const voice = msgtype === 'm.audio' && typeof content['org.matrix.msc3245.voice'] === 'object';
  return [
    {
      name: filename ?? fallbackName(msgtype),
      mimeType,
      size,
      ...(voice ? { voice: true } : {}),
      async read(signal) {
        if (size > matrixMediaMaxBytes) throw new MessagingAttachmentError(matrixMediaMaxBytes);
        const bytes = await download(url, signal);
        if (bytes.length > matrixMediaMaxBytes) throw new MessagingAttachmentError(matrixMediaMaxBytes);
        return bytes;
      },
    },
  ];
}

function fallbackMime(msgtype: string) {
  if (msgtype === 'm.image') return 'image/jpeg';
  if (msgtype === 'm.audio') return 'audio/ogg';
  if (msgtype === 'm.video') return 'video/mp4';
  return 'application/octet-stream';
}

function fallbackName(msgtype: string) {
  if (msgtype === 'm.image') return 'image.jpg';
  if (msgtype === 'm.audio') return 'audio.ogg';
  if (msgtype === 'm.video') return 'video.mp4';
  return 'file';
}
