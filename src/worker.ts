import PostalMime, { type Attachment } from 'postal-mime';

interface PaperlessTag {
	id: number;
	name: string;
}

// Some mail clients mark real documents as inline, so these are uploaded either way.
const DOCUMENT_MIME_TYPES = [
	'application/pdf',
	'application/msword',
	'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
];

function paperlessFetch(env: Env, path: string, init?: RequestInit): Promise<Response> {
	return fetch(`${env.PAPERLESS_API_BASE}${path}`, {
		...init,
		headers: {
			'CF-Access-Client-Id': env.CF_ACCESS_CLIENT_ID,
			'CF-Access-Client-Secret': env.CF_ACCESS_CLIENT_SECRET,
			Authorization: `Token ${env.PAPERLESS_TOKEN}`,
		},
		// Access redirects a rejected service token to a login page that returns 200.
		redirect: 'manual',
	});
}

/** "Audi A4" -> "audi-a4", so tags with spaces or punctuation can be written as hashtags. */
function toSlug(name: string): string {
	return name
		.toLowerCase()
		.replace(/[^\p{L}\p{N}_]+/gu, '-')
		.replace(/^-|-$/g, '');
}

async function fetchTags(env: Env): Promise<Map<string, number>> {
	const response = await paperlessFetch(env, '/tags/?page_size=1000');

	if (!response.ok) {
		console.warn(`Failed to fetch tags: ${response.status}`);
		return new Map();
	}

	const { results } = (await response.json()) as { results: PaperlessTag[] };
	return new Map(results.map((tag) => [toSlug(tag.name), tag.id]));
}

/** Only hashtags naming a real tag are removed: "Invoice #12345" keeps its number. */
function resolveHashtags(subject: string, tags: Map<string, number>): { title: string; tagIds: number[] } {
	const tagIds: number[] = [];
	const title = subject
		.replace(/#([\p{L}\p{N}_-]+)/gu, (hashtag, name: string) => {
			const tagId = tags.get(toSlug(name));
			if (tagId === undefined) {
				console.warn(`Tag "${name}" not found in Paperless`);
				return hashtag;
			}
			tagIds.push(tagId);
			return '';
		})
		.trim();

	return { title, tagIds };
}

function parseTagId(value: string | undefined): number[] {
	const tagId = parseInt(value ?? '');
	return isNaN(tagId) ? [] : [tagId];
}

function postDocument(env: Env, attachment: Attachment, title: string, tagIds: Iterable<number>): Promise<Response> {
	const filename = attachment.filename || 'UNKNOWN';
	const formData = new FormData();
	formData.append('document', new Blob([attachment.content]), filename);
	formData.append('title', title || filename);
	for (const tagId of tagIds) {
		formData.append('tags', String(tagId));
	}

	return paperlessFetch(env, '/documents/post_document/', { method: 'POST', body: formData });
}

export default {
	async email(message, env): Promise<void> {
		const msg = await PostalMime.parse(message.raw);

		// Checks the From header, not message.from: Cloudflare enforces the domain's DMARC policy on the
		// header, but anyone can put any address in the envelope.
		const sender = msg.from?.address?.toLowerCase();
		if (!sender?.endsWith(`@${env.ALLOWED_SENDER_DOMAIN}`)) {
			console.warn(`Rejected email from ${sender}`);
			message.setReject('Sender not allowed');
			return;
		}

		const ignoredMimeTypes = env.IGNORED_MIME_TYPES.split(',').map((t) => t.trim());

		console.log(`Email parsed: subject="${msg.subject}", attachments count=${msg.attachments.length}`);

		const subject = msg.subject ?? '';
		const tags = subject.includes('#') ? await fetchTags(env) : new Map<string, number>();
		const { title, tagIds: hashtagIds } = resolveHashtags(subject, tags);
		const tagIds = new Set([
			...parseTagId(env.PAPERLESS_FORCED_TAG),
			...(hashtagIds.length > 0 ? hashtagIds : parseTagId(env.PAPERLESS_DEFAULT_TAG)),
		]);

		let failed = false;
		for (const attachment of msg.attachments) {
			const { filename, mimeType } = attachment;

			if (ignoredMimeTypes.includes(mimeType)) {
				console.log(`Skipping attachment ${filename} with ignored MIME type ${mimeType}`);
				continue;
			}

			if (attachment.disposition === 'inline' && !DOCUMENT_MIME_TYPES.includes(mimeType)) {
				console.log(`Skipping inline attachment ${filename} with MIME type ${mimeType}`);
				continue;
			}

			const resp = await postDocument(env, attachment, title, tagIds);
			const body = await resp.text();
			if (resp.ok) {
				console.log(`Successfully submitted ${filename} (${mimeType}) to paperless: ${body}`);
			} else {
				console.warn(`Failed to submit ${filename} (${mimeType}): ${resp.status} ${body}`);
				failed = true;
			}
		}

		if (failed) {
			await message.forward(env.POSTMASTER_EMAIL);
		}
	},
} satisfies ExportedHandler<Env>;
