import { defineRouteMiddleware } from '@astrojs/starlight/route-data';

type Entry = App.Locals['starlightRoute']['sidebar'][number];

/** One tree in the sidebar: the current page opens to its headings, and releases go newest first. */
export const onRequest = defineRouteMiddleware(({ locals }) => {
	const route = locals.starlightRoute;
	const headings = route.headings
		.filter(({ depth }) => depth === 2 || depth === 3)
		.map(({ depth, slug, text }): Entry => ({
			type: 'link',
			label: text,
			href: `#${slug}`,
			isCurrent: false,
			badge: undefined,
			attrs: { class: depth === 3 ? 'sub' : undefined },
		}));
	const page: Entry = { type: 'group', label: route.entry.data.title, entries: headings, collapsed: false, badge: undefined };

	let listed = false;
	const nest = (entry: Entry): Entry => {
		if (entry.type === 'group') {
			const before = listed;
			const entries = entry.entries.map(nest);
			return { ...entry, entries, collapsed: entry.collapsed && listed === before };
		}
		if (!entry.isCurrent) return entry;
		listed = true;
		return headings.length ? { ...page, label: entry.label } : entry;
	};
	route.sidebar = route.sidebar.map(nest);

	for (const group of route.sidebar) {
		if (group.type === 'group' && group.label === 'Releases') {
			group.entries.sort((a, b) => b.label.localeCompare(a.label, 'en', { numeric: true }));
		}
	}
	const [first] = route.sidebar;
	if (!listed && first?.type === 'group') first.entries.push(page);
});
