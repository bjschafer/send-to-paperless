// Optional vars that wrangler.toml leaves unset, so `wrangler types` can't generate them.
interface Env {
	PAPERLESS_DEFAULT_TAG?: string;
	PAPERLESS_FORCED_TAG?: string;
}
