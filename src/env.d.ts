// Optional var that wrangler.toml leaves unset, so `wrangler types` can't generate it.
interface Env {
	PAPERLESS_DEFAULT_TAG?: string;
}
