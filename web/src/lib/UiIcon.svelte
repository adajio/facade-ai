<script lang="ts">
  const paths = {
    overview: 'M3 3h7v8H3z M14 3h7v5h-7z M3 15h7v6H3z M14 12h7v9h-7z',
    receipts: 'M3 7h7l2 2h9v11H3z M4 7V4h7l2 2h6v3',
    completeness: 'M9 5h12 M9 12h12 M9 19h12 M2 5l1.5 1.5L6 3 M2 12l1.5 1.5L6 10 M2 19l1.5 1.5L6 17',
    fragments: 'M4 9V4h5 M15 4h5v5 M20 15v5h-5 M9 20H4v-5 M8 8h8v8H8z',
    letters: 'M3 5h18v14H3z M3 6l9 7 9-7',
    copilot: 'M4 4h16v13h-9l-5 4v-4H4z M8 9h8 M8 12h5',
    members: 'M8 11a3 3 0 1 0 0-6 3 3 0 0 0 0 6 M2 20v-2a6 6 0 0 1 12 0v2 M15 5a3 3 0 0 1 0 6 M17 14a5 5 0 0 1 5 5',
    settings: 'M4 7h6m4 0h6M4 17h10m4 0h2 M14 4v6 M10 7h4 M14 17h4 M18 14v6',
    arrow: 'M4 12h15 M14 6l6 6-6 6',
    panel: 'M3 4h18v16H3z M9 4v16',
    menu: 'M3 6h18 M3 12h18 M3 18h18',
    user: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8 M4 21v-1a8 6 0 0 1 16 0v1',
    building: 'M3 21h18 M5 21V7l10-4v18 M15 9h4v12 M8 10v1m3-2v1m-3 4v1m3-2v1m-3 4v1m3-2v1',
  } as const;
  let { name, size = 19 }: { name: keyof typeof paths; size?: number } = $props();
</script>
<svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"><path d={paths[name]} /></svg>
