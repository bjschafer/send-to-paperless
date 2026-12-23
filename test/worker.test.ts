import assert from 'node:assert/strict';
import { afterEach, beforeEach, mock, test } from 'node:test';
import worker from '../src/worker.ts';

const env = {
	ALLOWED_SENDER_DOMAIN: 'example.com',
	CF_ACCESS_CLIENT_ID: 'id',
	CF_ACCESS_CLIENT_SECRET: 'secret',
	PAPERLESS_API_BASE: 'https://paperless.test/api',
	PAPERLESS_TOKEN: 'token',
	PAPERLESS_FORCED_TAG: '',
	POSTMASTER_EMAIL: 'postmaster@example.com',
	IGNORED_MIME_TYPES: 'application/pgp-keys,application/pgp-signature',
} satisfies Env;

const PDF = { type: 'application/pdf', name: 'bill.pdf', disposition: 'attachment' };

let uploads: FormData[];
let uploadResponse: () => Response;

beforeEach(() => {
	uploads = [];
	uploadResponse = () => Response.json('task-id');
	mock.method(console, 'log', () => {});
	mock.method(console, 'warn', () => {});
	mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
		if (url.includes('/tags/')) {
			return Response.json({
				results: [
					{ id: 1, name: 'Tax' },
					{ id: 2, name: 'todo' },
					{ id: 3, name: 'Audi e-tron GT' },
				],
			});
		}
		uploads.push(init.body as FormData);
		return uploadResponse();
	});
});

afterEach(() => mock.restoreAll());

async function send(
	subject: string,
	{
		from = 'Me <me@example.com>',
		attachments = [PDF],
		vars = {},
	}: { from?: string; attachments?: (typeof PDF)[]; vars?: Partial<Env> } = {},
) {
	const parts = attachments.map(
		({ type, name, disposition }) =>
			`--b\r\nContent-Type: ${type}; name="${name}"\r\nContent-Disposition: ${disposition}; filename="${name}"\r\n\r\ndata\r\n`,
	);
	const raw = `From: ${from}\r\nSubject: ${subject}\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n${parts.join('')}--b--\r\n`;
	const setReject = mock.fn((_reason: string) => {});
	const forward = mock.fn(async (_to: string) => {});
	// Only the members the handler touches; the rest of the message comes from the runtime.
	const message = { from: 'envelope@example.com', raw: new Response(raw).body, forward, setReject } as unknown as ForwardableEmailMessage;
	await worker.email(message, { ...env, ...vars });
	return { forwarded: forward.mock.calls.map((call) => call.arguments[0]), rejected: setReject.mock.callCount() > 0 };
}

test('sends each tag as its own form field', async () => {
	await send('#tax #todo Invoice', { vars: { PAPERLESS_FORCED_TAG: '11', PAPERLESS_DEFAULT_TAG: '24' } });
	assert.deepEqual(uploads[0].getAll('tags'), ['11', '1', '2']);
	assert.equal(uploads[0].get('title'), 'Invoice');
});

test('keeps a hashtag that names no tag, and applies the default tag', async () => {
	await send('Invoice #12345', { vars: { PAPERLESS_DEFAULT_TAG: '24' } });
	assert.equal(uploads[0].get('title'), 'Invoice #12345');
	assert.deepEqual(uploads[0].getAll('tags'), ['24']);
});

test('uploads under the attachment filename, which is also the fallback title', async () => {
	await send('#tax');
	assert.equal((uploads[0].get('document') as File).name, 'bill.pdf');
	assert.equal(uploads[0].get('title'), 'bill.pdf');
});

test('treats an Access login redirect as a failed upload', async () => {
	uploadResponse = () => new Response(null, { status: 302, headers: { Location: 'https://login.test' } });
	assert.deepEqual((await send('Invoice')).forwarded, ['postmaster@example.com']);
});

test('forwards an email once when several uploads fail', async () => {
	uploadResponse = () => new Response('nope', { status: 400 });
	assert.deepEqual((await send('Invoice', { attachments: [PDF, PDF] })).forwarded, ['postmaster@example.com']);
	assert.equal(uploads.length, 2);
});

test('skips ignored types and inline images, but not inline PDFs', async () => {
	const { forwarded } = await send('Invoice', {
		attachments: [
			{ type: 'application/pgp-keys', name: 'key.asc', disposition: 'attachment' },
			{ type: 'image/png', name: 'logo.png', disposition: 'inline' },
			{ ...PDF, disposition: 'inline' },
		],
	});
	assert.deepEqual(
		uploads.map((form) => (form.get('document') as File).name),
		['bill.pdf'],
	);
	assert.deepEqual(forwarded, []);
});

test('matches tags with spaces and punctuation by slug', async () => {
	await send('#audi-e-tron-gt Service');
	assert.deepEqual(uploads[0].getAll('tags'), ['3']);
	assert.equal(uploads[0].get('title'), 'Service');
});

test('accepts the allowed domain in any case', async () => {
	const { rejected } = await send('Invoice', { from: 'Me <Me@Example.COM>' });
	assert.equal(rejected, false);
	assert.equal(uploads.length, 1);
});

for (const from of [
	'biller@other.com',
	'x@example.com.evil.com',
	'x@notexample.com',
	'x@sub.example.com',
	'"me@example.com" <x@evil.com>',
	'undisclosed',
]) {
	test(`rejects mail from ${from} even when the envelope sender is allowed`, async () => {
		const { rejected, forwarded } = await send('Invoice', { from });
		assert.equal(rejected, true);
		assert.deepEqual(forwarded, []);
		assert.equal(uploads.length, 0);
	});
}
