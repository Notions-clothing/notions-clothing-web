/**
 * Server-side Brevo (formerly Sendinblue) Transactional Email Service
 *
 * Automatically supports BOTH:
 * 1. Brevo REST API v3 (https://api.brevo.com/v3/smtp/email) when BREVO_API_KEY starts with `xkeysib-`
 * 2. Brevo SMTP Relay (smtp-relay.brevo.com:587 STARTTLS) when using an SMTP key (`xsmtpsib-...`) or BREVO_SMTP_USER/PASS
 *
 * NOTE: This service runs strictly on the server-side. Do not import in client components.
 */

import net from 'net';
import tls from 'tls';
import crypto from 'crypto';

const BREVO_API_BASE_URL = 'https://api.brevo.com/v3';
const DEFAULT_SENDER_EMAIL = 'aadithenterprises441@gmail.com';
const DEFAULT_SENDER_NAME = 'NOTIONS Opulent Clothing';
const DEFAULT_SMTP_HOST = 'smtp-relay.brevo.com';
const DEFAULT_SMTP_PORT = 587;
const SMTP_TIMEOUT_MS = 12_000;

export interface BrevoEmailRecipient {
  email: string;
  name?: string;
}

export interface BrevoEmailAttachment {
  name: string;
  url?: string;
  content?: string; // Base64 encoded string
}

export interface SendBrevoEmailOptions {
  to: BrevoEmailRecipient[] | BrevoEmailRecipient | string | string[];
  subject: string;
  htmlContent?: string;
  textContent?: string;
  sender?: BrevoEmailRecipient;
  replyTo?: BrevoEmailRecipient;
  cc?: BrevoEmailRecipient[];
  bcc?: BrevoEmailRecipient[];
  attachment?: BrevoEmailAttachment[];
  headers?: Record<string, string>;
  params?: Record<string, unknown>;
  templateId?: number;
  tags?: string[];
}

export interface BrevoSuccessResponse {
  success: true;
  messageId: string;
  transport?: 'rest' | 'smtp';
}

export interface BrevoErrorResponse {
  success: false;
  error: string;
  code?: string;
  statusCode?: number;
}

export type BrevoSendEmailResult = BrevoSuccessResponse | BrevoErrorResponse;

export interface BrevoConfigSummary {
  isConfigured: boolean;
  hasApiKey: boolean;
  hasSmtpConfig: boolean;
  transport: 'rest' | 'smtp' | 'none';
  senderEmail: string;
  senderName: string;
}

export interface BrevoAccountInfo {
  email: string;
  firstName?: string;
  lastName?: string;
  companyName?: string;
}

export interface BrevoConnectionCheckResult {
  success: boolean;
  transport?: 'rest' | 'smtp';
  account?: BrevoAccountInfo;
  error?: string;
  statusCode?: number;
}

function assertServerEnvironment(): void {
  if (typeof window !== 'undefined') {
    throw new Error(
      '[Brevo Service] This email service is strictly server-side and must not be bundled or executed in the browser.'
    );
  }
}

function cleanEnvString(val?: string | null): string {
  if (!val) return '';
  return val.trim().replace(/^["']|["']$/g, '').trim();
}

function isRestApiKey(key: string): boolean {
  return key.startsWith('xkeysib-');
}

function isSmtpRelayKey(key: string): boolean {
  return key.startsWith('xsmtpsib-');
}

function getSmtpSettings(): { host: string; port: number; user: string; pass: string } {
  const apiKey = cleanEnvString(process.env.BREVO_API_KEY);
  const host = cleanEnvString(process.env.BREVO_SMTP_HOST) || DEFAULT_SMTP_HOST;
  const port = Number(cleanEnvString(process.env.BREVO_SMTP_PORT)) || DEFAULT_SMTP_PORT;
  const user = cleanEnvString(process.env.BREVO_SMTP_USER);
  const pass = cleanEnvString(process.env.BREVO_SMTP_PASS) || (isSmtpRelayKey(apiKey) ? apiKey : '');
  return { host, port, user, pass };
}

function normalizeRecipients(
  input: BrevoEmailRecipient[] | BrevoEmailRecipient | string | string[]
): BrevoEmailRecipient[] {
  if (Array.isArray(input)) {
    return input
      .map((item) =>
        typeof item === 'string'
          ? { email: item.trim() }
          : { email: item.email.trim(), name: item.name?.trim() }
      )
      .filter((r) => Boolean(r.email));
  }

  if (typeof input === 'string') {
    const trimmed = input.trim();
    return trimmed ? [{ email: trimmed }] : [];
  }

  if (input && typeof input === 'object' && input.email) {
    return [{ email: input.email.trim(), name: input.name?.trim() }];
  }

  return [];
}

/**
 * Retrieves the current Brevo configuration from environment variables.
 */
export function getBrevoConfig(): BrevoConfigSummary {
  assertServerEnvironment();

  const apiKey = cleanEnvString(process.env.BREVO_API_KEY);
  const smtp = getSmtpSettings();
  const senderEmail = cleanEnvString(process.env.BREVO_SENDER_EMAIL) || DEFAULT_SENDER_EMAIL;
  const senderName = cleanEnvString(process.env.BREVO_SENDER_NAME) || DEFAULT_SENDER_NAME;

  const hasRestKey = Boolean(apiKey && isRestApiKey(apiKey));
  const hasSmtp = Boolean(smtp.user && smtp.pass);
  const transport: 'rest' | 'smtp' | 'none' = hasRestKey ? 'rest' : hasSmtp ? 'smtp' : 'none';

  return {
    isConfigured: Boolean((hasRestKey || hasSmtp) && senderEmail),
    hasApiKey: hasRestKey,
    hasSmtpConfig: hasSmtp,
    transport,
    senderEmail,
    senderName,
  };
}

export function isBrevoConfigured(): boolean {
  return getBrevoConfig().isConfigured;
}

// ====================================================
// NATIVE SMTP STARTTLS TRANSPORT (for xsmtpsib-* keys)
// ====================================================
function encodeMimeHeader(value: string): string {
  const clean = value.replace(/[\r\n]+/g, ' ').trim();
  if (/^[\x20-\x7E]*$/.test(clean)) return clean;
  return `=?UTF-8?B?${Buffer.from(clean, 'utf8').toString('base64')}?=`;
}

function formatAddress(r: BrevoEmailRecipient): string {
  const email = r.email.replace(/[\r\n<>]/g, '').trim();
  if (!r.name || !r.name.trim()) return `<${email}>`;
  const cleanName = r.name.replace(/["\\\r\n]/g, '').trim();
  return `${encodeMimeHeader(cleanName)} <${email}>`;
}

function wrapBase64(str: string): string {
  const b64 = Buffer.from(str, 'utf8').toString('base64');
  return b64.replace(/.{1,76}/g, '$&\r\n').trimEnd();
}

function buildMimeMessage(params: {
  messageId: string;
  sender: BrevoEmailRecipient;
  to: BrevoEmailRecipient[];
  cc?: BrevoEmailRecipient[];
  replyTo?: BrevoEmailRecipient;
  subject: string;
  textContent?: string;
  htmlContent?: string;
  customHeaders?: Record<string, string>;
}): string {
  const boundary = `----=_Notions_${crypto.randomBytes(12).toString('hex')}`;
  const headers: string[] = [
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: ${params.messageId}`,
    `From: ${formatAddress(params.sender)}`,
    `To: ${params.to.map(formatAddress).join(', ')}`,
    `Subject: ${encodeMimeHeader(params.subject)}`,
    `MIME-Version: 1.0`,
  ];

  if (params.cc && params.cc.length > 0) {
    headers.push(`Cc: ${params.cc.map(formatAddress).join(', ')}`);
  }

  if (params.replyTo && params.replyTo.email) {
    headers.push(`Reply-To: ${formatAddress(params.replyTo)}`);
  }

  if (params.customHeaders) {
    for (const [k, v] of Object.entries(params.customHeaders)) {
      const safeKey = k.replace(/[\r\n:]/g, '').trim();
      const safeVal = String(v).replace(/[\r\n]+/g, ' ').trim();
      if (safeKey && safeVal) headers.push(`${safeKey}: ${safeVal}`);
    }
  }

  const textBody = params.textContent || 'Please view this email in an HTML-compatible mail client.';

  if (params.htmlContent) {
    headers.push(`Content-Type: multipart/alternative; boundary="${boundary}"`);
    const parts = [
      `--${boundary}`,
      `Content-Type: text/plain; charset="UTF-8"`,
      `Content-Transfer-Encoding: base64`,
      ``,
      wrapBase64(textBody),
      `--${boundary}`,
      `Content-Type: text/html; charset="UTF-8"`,
      `Content-Transfer-Encoding: base64`,
      ``,
      wrapBase64(params.htmlContent),
      `--${boundary}--`,
    ];
    return `${headers.join('\r\n')}\r\n\r\n${parts.join('\r\n')}\r\n`;
  }

  headers.push(`Content-Type: text/plain; charset="UTF-8"`);
  headers.push(`Content-Transfer-Encoding: base64`);
  return `${headers.join('\r\n')}\r\n\r\n${wrapBase64(textBody)}\r\n`;
}

async function sendViaBrevoSmtp(params: {
  sender: BrevoEmailRecipient;
  to: BrevoEmailRecipient[];
  cc?: BrevoEmailRecipient[];
  bcc?: BrevoEmailRecipient[];
  replyTo?: BrevoEmailRecipient;
  subject: string;
  htmlContent?: string;
  textContent?: string;
  headers?: Record<string, string>;
}): Promise<BrevoSendEmailResult> {
  const smtp = getSmtpSettings();
  if (!smtp.user || !smtp.pass) {
    return {
      success: false,
      error: 'Brevo SMTP credentials missing. Set BREVO_SMTP_USER and BREVO_SMTP_PASS.',
    };
  }

  const allEnvelopeRecipients = [
    ...params.to,
    ...(params.cc || []),
    ...(params.bcc || []),
  ]
    .map((r) => r.email.replace(/[\r\n<>]/g, '').trim())
    .filter(Boolean);

  const uniqueEnvelopeRecipients = Array.from(new Set(allEnvelopeRecipients));
  const messageId = `<${Date.now()}.${crypto.randomBytes(6).toString('hex')}@notionsonline.in>`;
  const mime = buildMimeMessage({
    messageId,
    sender: params.sender,
    to: params.to,
    cc: params.cc,
    replyTo: params.replyTo,
    subject: params.subject,
    textContent: params.textContent,
    htmlContent: params.htmlContent,
    customHeaders: params.headers,
  });

  // Dot-stuff lines beginning with '.' per RFC 5321
  const stuffedMime = mime.replace(/(^|\r\n)\./g, '$1..');

  return new Promise<BrevoSendEmailResult>((resolve) => {
    let settled = false;
    const finish = (result: BrevoSendEmailResult) => {
      if (settled) return;
      settled = true;
      try {
        activeSocket.destroy();
      } catch {}
      resolve(result);
    };

    let activeSocket: net.Socket | tls.TLSSocket = net.createConnection(smtp.port, smtp.host);
    activeSocket.setTimeout(SMTP_TIMEOUT_MS);

    let buffer = '';
    const waitQueue: Array<(res: { code: number; text: string }) => void> = [];

    const onData = (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      while (buffer.includes('\r\n')) {
        const lines = buffer.split('\r\n');
        // Keep trailing incomplete fragment
        buffer = lines.pop() || '';
        for (const line of lines) {
          if (!line) continue;
          // Multi-line SMTP response has '-' at index 3; final line has space
          if (line.length >= 4 && line[3] === '-') {
            continue;
          }
          const code = parseInt(line.slice(0, 3), 10) || 0;
          const next = waitQueue.shift();
          if (next) next({ code, text: line });
        }
      }
    };

    const readResponse = (): Promise<{ code: number; text: string }> =>
      new Promise((res) => waitQueue.push(res));

    const sendCommand = async (cmd: string): Promise<{ code: number; text: string }> => {
      const p = readResponse();
      activeSocket.write(`${cmd}\r\n`);
      return p;
    };

    const attachErrorHandlers = (sock: net.Socket | tls.TLSSocket) => {
      sock.on('error', (err) => {
        finish({ success: false, error: `Brevo SMTP connection error: ${err.message}` });
      });
      sock.on('timeout', () => {
        finish({ success: false, error: 'Brevo SMTP connection timed out.' });
      });
    };

    activeSocket.on('data', onData);
    attachErrorHandlers(activeSocket);

    (async () => {
      try {
        const greeting = await readResponse();
        if (greeting.code !== 220) {
          return finish({ success: false, error: `SMTP greeting failed: ${greeting.text}` });
        }

        const ehlo1 = await sendCommand('EHLO notionsonline.in');
        if (ehlo1.code !== 250) {
          return finish({ success: false, error: `SMTP EHLO failed: ${ehlo1.text}` });
        }

        const starttls = await sendCommand('STARTTLS');
        if (starttls.code !== 220) {
          return finish({ success: false, error: `SMTP STARTTLS rejected: ${starttls.text}` });
        }

        // Upgrade socket to TLS
        activeSocket.removeListener('data', onData);
        const tlsSocket = tls.connect({
          socket: activeSocket,
          servername: smtp.host,
        });
        tlsSocket.setTimeout(SMTP_TIMEOUT_MS);
        activeSocket = tlsSocket;
        activeSocket.on('data', onData);
        attachErrorHandlers(activeSocket);

        await new Promise<void>((res, rej) => {
          tlsSocket.once('secureConnect', () => res());
          tlsSocket.once('error', rej);
        });

        const ehlo2 = await sendCommand('EHLO notionsonline.in');
        if (ehlo2.code !== 250) {
          return finish({ success: false, error: `SMTP TLS EHLO failed: ${ehlo2.text}` });
        }

        const authInit = await sendCommand('AUTH LOGIN');
        if (authInit.code !== 334) {
          return finish({ success: false, error: `SMTP AUTH LOGIN failed: ${authInit.text}` });
        }

        const userResp = await sendCommand(Buffer.from(smtp.user, 'utf8').toString('base64'));
        if (userResp.code !== 334) {
          return finish({ success: false, error: `SMTP username rejected: ${userResp.text}` });
        }

        const passResp = await sendCommand(Buffer.from(smtp.pass, 'utf8').toString('base64'));
        if (passResp.code !== 235) {
          const hint = passResp.text.toLowerCase().includes('unauthorized ip')
            ? ' (In Brevo dashboard -> Settings -> Security -> Authorized IPs, disable IP blocking so Vercel & server IPs can send mail.)'
            : '';
          return finish({
            success: false,
            error: `Brevo SMTP auth rejected: ${passResp.text}${hint}`,
            statusCode: passResp.code,
          });
        }

        const senderEmailClean = params.sender.email.replace(/[\r\n<>]/g, '').trim();
        const mailFrom = await sendCommand(`MAIL FROM:<${senderEmailClean}>`);
        if (mailFrom.code !== 250) {
          return finish({
            success: false,
            error: `Brevo SMTP MAIL FROM rejected (${senderEmailClean}): ${mailFrom.text}`,
            statusCode: mailFrom.code,
          });
        }

        for (const rcpt of uniqueEnvelopeRecipients) {
          const rcptRes = await sendCommand(`RCPT TO:<${rcpt}>`);
          if (rcptRes.code !== 250 && rcptRes.code !== 251) {
            return finish({
              success: false,
              error: `Brevo SMTP recipient rejected (${rcpt}): ${rcptRes.text}`,
              statusCode: rcptRes.code,
            });
          }
        }

        const dataInit = await sendCommand('DATA');
        if (dataInit.code !== 354) {
          return finish({ success: false, error: `Brevo SMTP DATA rejected: ${dataInit.text}` });
        }

        const bodyPromise = readResponse();
        activeSocket.write(`${stuffedMime}\r\n.\r\n`);
        const bodyRes = await bodyPromise;
        if (bodyRes.code !== 250) {
          return finish({
            success: false,
            error: `Brevo SMTP message delivery rejected: ${bodyRes.text}`,
            statusCode: bodyRes.code,
          });
        }

        sendCommand('QUIT').catch(() => {});
        finish({ success: true, messageId, transport: 'smtp' });
      } catch (err: any) {
        finish({
          success: false,
          error: err?.message || 'Unexpected error sending email via Brevo SMTP',
        });
      }
    })();
  });
}

/**
 * Sends a transactional email via Brevo (REST API v3 for xkeysib-* keys, or SMTP Relay for xsmtpsib-* keys).
 */
export async function sendBrevoEmail(
  options: SendBrevoEmailOptions
): Promise<BrevoSendEmailResult> {
  assertServerEnvironment();

  const apiKey = cleanEnvString(process.env.BREVO_API_KEY);
  const smtp = getSmtpSettings();
  const hasRestKey = Boolean(apiKey && isRestApiKey(apiKey));
  const hasSmtp = Boolean(smtp.user && smtp.pass);

  if (!hasRestKey && !hasSmtp) {
    return {
      success: false,
      error:
        'Brevo credentials are missing. Set BREVO_API_KEY (xkeysib-...) or BREVO_SMTP_USER + BREVO_SMTP_PASS (xsmtpsib-...).',
    };
  }

  const defaultSenderEmail = cleanEnvString(process.env.BREVO_SENDER_EMAIL) || DEFAULT_SENDER_EMAIL;
  const defaultSenderName = cleanEnvString(process.env.BREVO_SENDER_NAME) || DEFAULT_SENDER_NAME;

  const senderEmail = options.sender?.email?.trim() || defaultSenderEmail;
  const senderName = options.sender?.name?.trim() || defaultSenderName;

  if (!senderEmail) {
    return {
      success: false,
      error: 'Brevo sender email is missing. Set BREVO_SENDER_EMAIL or provide sender.email in options.',
    };
  }

  const recipients = normalizeRecipients(options.to);
  if (recipients.length === 0) {
    return {
      success: false,
      error: 'At least one valid recipient email is required.',
    };
  }

  if (!options.subject?.trim()) {
    return {
      success: false,
      error: 'Email subject cannot be empty.',
    };
  }

  if (!options.htmlContent && !options.textContent && !options.templateId) {
    return {
      success: false,
      error: 'Email content is missing. Provide htmlContent, textContent, or templateId.',
    };
  }

  // If configured with SMTP Relay credentials (and no REST API v3 xkeysib- key), use native SMTP STARTTLS directly
  if (!hasRestKey && hasSmtp) {
    return sendViaBrevoSmtp({
      sender: { email: senderEmail, name: senderName },
      to: recipients,
      cc: options.cc && options.cc.length > 0 ? normalizeRecipients(options.cc) : undefined,
      bcc: options.bcc && options.bcc.length > 0 ? normalizeRecipients(options.bcc) : undefined,
      replyTo: options.replyTo,
      subject: options.subject.trim(),
      htmlContent: options.htmlContent,
      textContent: options.textContent,
      headers: options.headers,
    });
  }

  // Official Brevo API v3 transactional email payload
  const payload: Record<string, unknown> = {
    sender: senderName ? { name: senderName, email: senderEmail } : { email: senderEmail },
    to: recipients,
    subject: options.subject.trim(),
  };

  if (options.htmlContent) payload.htmlContent = options.htmlContent;
  if (options.textContent) payload.textContent = options.textContent;
  if (options.templateId) payload.templateId = options.templateId;
  if (options.replyTo && options.replyTo.email) {
    payload.replyTo = {
      email: options.replyTo.email.trim(),
      ...(options.replyTo.name ? { name: options.replyTo.name.trim() } : {}),
    };
  }
  if (options.cc && options.cc.length > 0) payload.cc = normalizeRecipients(options.cc);
  if (options.bcc && options.bcc.length > 0) payload.bcc = normalizeRecipients(options.bcc);
  if (options.attachment && options.attachment.length > 0) payload.attachment = options.attachment;
  if (options.headers && Object.keys(options.headers).length > 0) payload.headers = options.headers;
  if (options.params && Object.keys(options.params).length > 0) payload.params = options.params;
  if (options.tags && options.tags.length > 0) {
    payload.tags = options.tags.map((t) => t.trim()).filter(Boolean);
  }

  try {
    const response = await fetch(`${BREVO_API_BASE_URL}/smtp/email`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'api-key': apiKey,
      },
      body: JSON.stringify(payload),
    });

    const responseData = await response.json().catch(() => null);

    if (!response.ok) {
      // Fallback to SMTP if REST API failed and SMTP credentials exist
      if (hasSmtp) {
        return sendViaBrevoSmtp({
          sender: { email: senderEmail, name: senderName },
          to: recipients,
          cc: options.cc && options.cc.length > 0 ? normalizeRecipients(options.cc) : undefined,
          bcc: options.bcc && options.bcc.length > 0 ? normalizeRecipients(options.bcc) : undefined,
          replyTo: options.replyTo,
          subject: options.subject.trim(),
          htmlContent: options.htmlContent,
          textContent: options.textContent,
          headers: options.headers,
        });
      }

      const errorMessage =
        responseData && typeof responseData === 'object' && 'message' in responseData
          ? String((responseData as { message: unknown }).message)
          : `Brevo API returned status ${response.status} (${response.statusText})`;

      const errorCode =
        responseData && typeof responseData === 'object' && 'code' in responseData
          ? String((responseData as { code: unknown }).code)
          : undefined;

      console.error('[Brevo Service] API request failed:', {
        statusCode: response.status,
        code: errorCode,
        message: errorMessage,
      });

      return {
        success: false,
        error: errorMessage,
        code: errorCode,
        statusCode: response.status,
      };
    }

    const messageId =
      responseData && typeof responseData === 'object' && 'messageId' in responseData
        ? String((responseData as { messageId: unknown }).messageId)
        : '';

    return {
      success: true,
      messageId,
      transport: 'rest',
    };
  } catch (error) {
    const message =
      error instanceof Error ? error.message : 'Unknown network error sending email via Brevo API';
    console.error('[Brevo Service] Network exception occurred:', message);
    return {
      success: false,
      error: message,
    };
  }
}

/**
 * Validates Brevo authentication (REST API v3 if xkeysib- key is set, otherwise SMTP configuration).
 */
export async function verifyBrevoConnection(): Promise<BrevoConnectionCheckResult> {
  assertServerEnvironment();

  const config = getBrevoConfig();
  if (!config.isConfigured) {
    return {
      success: false,
      error: 'Brevo credentials are missing.',
    };
  }

  if (config.transport === 'smtp') {
    return {
      success: true,
      transport: 'smtp',
      account: {
        email: config.senderEmail,
        companyName: config.senderName,
      },
    };
  }

  const apiKey = cleanEnvString(process.env.BREVO_API_KEY);
  try {
    const response = await fetch(`${BREVO_API_BASE_URL}/account`, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'api-key': apiKey,
      },
    });

    const data = await response.json().catch(() => null);

    if (!response.ok) {
      const errorMessage =
        data && typeof data === 'object' && 'message' in data
          ? String((data as { message: unknown }).message)
          : `Brevo account verification failed with status ${response.status}`;

      return {
        success: false,
        transport: 'rest',
        error: errorMessage,
        statusCode: response.status,
      };
    }

    return {
      success: true,
      transport: 'rest',
      account: {
        email: data?.email || config.senderEmail,
        firstName: data?.firstName,
        lastName: data?.lastName,
        companyName: data?.companyName,
      },
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Failed to connect to Brevo API';
    return {
      success: false,
      transport: 'rest',
      error: message,
    };
  }
}
