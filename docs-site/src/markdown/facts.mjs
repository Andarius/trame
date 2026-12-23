import { iconNode, logoFor } from './icons.mjs';

const TONES = { started: 'ok', moved: 'ok', rejected: 'bad', error: 'bad', failed: 'bad' };

const text = (node) => (node.type === 'text' ? node.value : (node.children ?? []).map(text).join(''));
const el = (tagName, properties, children = []) => ({ type: 'element', tagName, properties, children });
const kids = (node, ...tags) => (node?.children ?? []).filter((c) => tags.includes(c.tagName));
const dot = (tone) => el('span', { className: ['dot', tone], ariaHidden: 'true' });
const slug = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '').slice(0, 60);

/**
 * Gives every table row an anchor, a logo or a status dot, and turns `… | Cause | Fix` tables into error cards.
 * The filter in components/Sidebar.astro finds rows by those anchors.
 */
export function rehypeFacts() {
	return (tree) => {
		const ids = new Set();

		const anchor = (label) => {
			const base = `fact-${slug(label)}`;
			let id = base;
			for (let n = 2; ids.has(id); n++) id = `${base}-${n}`;
			ids.add(id);
			return id;
		};
		const addLogo = (node, label = text(node)) => {
			const logo = logoFor(label);
			if (logo) node.children.unshift(iconNode(logo));
		};

		const table = (node) => {
			const head = kids(kids(node, 'thead')[0], 'tr').flatMap((tr) => kids(tr, 'th'));
			const names = head.map((th) => text(th).trim());
			const rows = kids(node, 'tbody').flatMap((body) => kids(body, 'tr'));
			const errors = names.length === 3 && names[1] === 'Cause' && names[2] === 'Fix';
			const status = /^(status|phase)$/i.test(names[0] ?? '');
			head.forEach((th) => addLogo(th));
			const cards = [];
			for (const row of rows) {
				const cells = kids(row, 'td');
				const label = text(cells[0] ?? row).trim();
				if (!label) continue;
				const id = anchor(label);
				const tone = errors ? 'bad' : status ? (TONES[label] ?? 'off') : undefined;
				if (errors) {
					cards.push(
						el('div', { className: ['error-card'], id }, [
							el('p', { className: ['error-message'] }, [dot(tone), el('span', {}, cells[0].children)]),
							el('dl', {}, [1, 2].flatMap((n) => [el('dt', {}, head[n].children), el('dd', {}, cells[n].children)])),
						])
					);
				} else {
					row.properties = { ...row.properties, id };
					if (tone) cells[0].children.unshift(dot(tone));
					else addLogo(cells[0], label);
				}
			}
			if (!errors) return el('div', { className: ['table'] }, [node]);
			return el('div', { className: ['error-cards'] }, [el('p', { className: ['error-cards-title'] }, head[0].children), ...cards]);
		};

		const walk = (node) => {
			node.children?.forEach((child, i) => {
				if (/^h[1-6]$/.test(child.tagName)) {
					addLogo(child);
				} else if (child.tagName === 'table') {
					node.children[i] = table(child);
				} else {
					if (child.tagName === 'li' && child.children[0]?.tagName === 'strong') addLogo(child.children[0]);
					walk(child);
				}
			});
		};
		walk(tree);
	};
}
