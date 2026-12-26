<script lang="ts">
	import favicon from '$lib/assets/favicon.svg';

	let { children } = $props();
</script>

<svelte:head>
	<link rel="icon" href={favicon} />
</svelte:head>

{@render children()}

<style>
	:global(:root) {
		--color-text: #334155;
		--color-text-muted: #526076;
		--color-border: #a9b4c4;
		--color-hairline: #e2e8f0;
		--color-accent-soft: #eef4ff;
		--color-accent: #1d5fd1;
		--color-accent-contrast: white;
		--color-surface: white;
		--color-danger: #9f1c12;
	}
	@media (prefers-color-scheme: dark) {
		:global(:root) {
			--color-text: #d4dbe6;
			--color-text-muted: #a8b3c4;
			--color-border: #5f6b7d;
			--color-hairline: #303846;
			--color-accent-soft: #1c2a44;
			--color-accent: #4b82e6;
			--color-accent-contrast: #07101f;
			--color-surface: #101620;
			--color-danger: #fca5a5;
		}
	}
</style>
