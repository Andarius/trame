// The marks the app draws (crates/trame-desktop/ui/src/term/agent-mark.ts, LinkPreview.tsx, agents/BotTriggers.tsx),
// with Starlight's own for Slack, Telegram, Linux and macOS. The `line` ones are Lucide's, as in the app.
const ICONS = {
	github: {
		viewBox: '0 0 16 16',
		shapes: [
			['path', { d: 'M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8z' }],
		],
	},
	gitlab: {
		viewBox: '0 0 24 24',
		color: '#fc6d26',
		shapes: [
			['path', { d: 'm23.6 9.593-.034-.086L20.3.981a.851.851 0 0 0-.336-.405.875.875 0 0 0-1 .054.875.875 0 0 0-.29.44l-2.205 6.748H7.538L5.332 1.07a.857.857 0 0 0-.29-.441.875.875 0 0 0-1-.054.859.859 0 0 0-.336.405L.433 9.502l-.032.086a6.066 6.066 0 0 0 2.012 7.01l.011.009.03.021 4.976 3.727 2.462 1.863 1.5 1.132a1.009 1.009 0 0 0 1.219 0l1.5-1.132 2.461-1.863 5.006-3.749.013-.01a6.068 6.068 0 0 0 2.009-7.003z' }],
		],
	},
	slack: {
		viewBox: '0 0 24 24',
		shapes: [
			['path', { d: 'M5.042 15.165a2.528 2.528 0 0 1-2.52 2.523A2.528 2.528 0 0 1 0 15.165a2.527 2.527 0 0 1 2.522-2.52h2.52v2.52Zm1.271 0a2.527 2.527 0 0 1 2.521-2.52 2.527 2.527 0 0 1 2.521 2.52v6.313A2.528 2.528 0 0 1 8.834 24a2.528 2.528 0 0 1-2.521-2.522v-6.313ZM8.834 5.042a2.528 2.528 0 0 1-2.521-2.52A2.528 2.528 0 0 1 8.834 0a2.528 2.528 0 0 1 2.521 2.522v2.52H8.834Zm0 1.271a2.528 2.528 0 0 1 2.521 2.521 2.528 2.528 0 0 1-2.521 2.521H2.522A2.528 2.528 0 0 1 0 8.834a2.528 2.528 0 0 1 2.522-2.521h6.312Zm10.122 2.521a2.528 2.528 0 0 1 2.522-2.521A2.528 2.528 0 0 1 24 8.834a2.528 2.528 0 0 1-2.522 2.521h-2.522V8.834Zm-1.268 0a2.528 2.528 0 0 1-2.523 2.521 2.527 2.527 0 0 1-2.52-2.521V2.522A2.527 2.527 0 0 1 15.165 0a2.528 2.528 0 0 1 2.523 2.522v6.312Zm-2.523 10.122a2.528 2.528 0 0 1 2.523 2.522A2.528 2.528 0 0 1 15.165 24a2.527 2.527 0 0 1-2.52-2.522v-2.522h2.52Zm0-1.268a2.527 2.527 0 0 1-2.52-2.523 2.526 2.526 0 0 1 2.52-2.52h6.313A2.527 2.527 0 0 1 24 15.165a2.528 2.528 0 0 1-2.522 2.523h-6.313Z' }],
		],
	},
	telegram: {
		viewBox: '0 0 24 24',
		shapes: [
			['path', { d: 'M22.265 2.428a2.048 2.048 0 0 0-2.078-.324L2.266 9.339a2.043 2.043 0 0 0 .104 3.818l3.625 1.261 2.02 6.682a.998.998 0 0 0 .119.252c.008.012.019.02.027.033a.988.988 0 0 0 .211.215.972.972 0 0 0 .07.05.986.986 0 0 0 .31.136l.013.001.006.003a1.022 1.022 0 0 0 .203.02l.018-.003a.993.993 0 0 0 .301-.052c.023-.008.042-.02.064-.03a.993.993 0 0 0 .205-.114 250.76 250.76 0 0 1 .152-.129l2.702-2.983 4.03 3.122a2.023 2.023 0 0 0 1.241.427 2.054 2.054 0 0 0 2.008-1.633l3.263-16.017a2.03 2.03 0 0 0-.693-1.97ZM9.37 14.736a.994.994 0 0 0-.272.506l-.31 1.504-.784-2.593 4.065-2.117Zm8.302 5.304-4.763-3.69a1.001 1.001 0 0 0-1.353.12l-.866.955.306-1.487 7.083-7.083a1 1 0 0 0-1.169-1.593L6.745 12.554 3.02 11.191 20.999 4Z' }],
		],
	},
	linux: {
		viewBox: '0 0 24 24',
		shapes: [
			['path', { d: 'M19.7 17.6c-.1-.2-.2-.4-.2-.6 0-.4-.2-.7-.5-1-.1-.1-.3-.2-.4-.2.6-1.8-.3-3.6-1.3-4.9-.8-1.2-2-2.1-1.9-3.7 0-1.9.2-5.4-3.3-5.1-3.6.2-2.6 3.9-2.7 5.2 0 1.1-.5 2.2-1.3 3.1-.2.2-.4.5-.5.7-1 1.2-1.5 2.8-1.5 4.3-.2.2-.4.4-.5.6-.1.1-.2.2-.2.3-.1.1-.3.2-.5.3-.4.1-.7.3-.9.7-.1.3-.2.7-.1 1.1.1.2.1.4 0 .7-.2.4-.2.9 0 1.4.3.4.8.5 1.5.6.5 0 1.1.2 1.6.4.5.3 1.1.5 1.7.5.3 0 .7-.1 1-.2.3-.2.5-.4.6-.7.4 0 1-.2 1.7-.2.6 0 1.2.2 2 .1 0 .1 0 .2.1.3.2.5.7.9 1.3 1h.2c.8-.1 1.6-.5 2.1-1.1.4-.4.9-.7 1.4-.9.6-.3 1-.5 1.1-1 .1-.7-.1-1.1-.5-1.7zM12.8 4.8c.6.1 1.1.6 1 1.2 0 .3-.1.6-.3.9h-.1c-.2-.1-.3-.1-.4-.2.1-.1.1-.3.2-.5 0-.4-.2-.7-.4-.7-.3 0-.5.3-.5.7v.1c-.1-.1-.3-.1-.4-.2V6c-.1-.5.3-1.1.9-1.2zm-.3 2c.1.1.3.2.4.2.1 0 .3.1.4.2.2.1.4.2.4.5s-.3.6-.9.8c-.2.1-.3.1-.4.2-.3.2-.6.3-1 .3-.3 0-.6-.2-.8-.4-.1-.1-.2-.2-.4-.3-.1-.1-.3-.3-.4-.6 0-.1.1-.2.2-.3.3-.2.4-.3.5-.4l.1-.1c.2-.3.6-.5 1-.5.3.1.6.2.9.4zM10.4 5c.4 0 .7.4.8 1.1v.2c-.1 0-.3.1-.4.2v-.2c0-.3-.2-.6-.4-.5-.2 0-.3.3-.3.6 0 .2.1.3.2.4 0 0-.1.1-.2.1-.2-.2-.4-.5-.4-.8 0-.6.3-1.1.7-1.1zm-1 16.1c-.7.3-1.6.2-2.2-.2-.6-.3-1.1-.4-1.8-.4-.5-.1-1-.1-1.1-.3-.1-.2-.1-.5.1-1 .1-.3.1-.6 0-.9-.1-.3-.1-.5 0-.8.1-.3.3-.4.6-.5.3-.1.5-.2.7-.4.1-.1.2-.2.3-.4.3-.4.5-.6.8-.6.6.1 1.1 1 1.5 1.9.2.3.4.7.7 1 .4.5.9 1.2.9 1.6 0 .5-.2.8-.5 1zm4.9-2.2c0 .1 0 .1-.1.2-1.2.9-2.8 1-4.1.3l-.6-.9c.9-.1.7-1.3-1.2-2.5-2-1.3-.6-3.7.1-4.8.1-.1.1 0-.3.8-.3.6-.9 2.1-.1 3.2 0-.8.2-1.6.5-2.4.7-1.3 1.2-2.8 1.5-4.3.1.1.1.1.2.1.1.1.2.2.3.2.2.3.6.4.9.4h.1c.4 0 .8-.1 1.1-.4.1-.1.2-.2.4-.2.3-.1.6-.3.9-.6.4 1.3.8 2.5 1.4 3.6.4.8.7 1.6.9 2.5.3 0 .7.1 1 .3.8.4 1.1.7 1 1.2H18c0-.3-.2-.6-.9-.9-.7-.3-1.3-.3-1.5.4-.1 0-.2.1-.3.1-.8.4-.8 1.5-.9 2.6.1.4 0 .7-.1 1.1zm4.6.6c-.6.2-1.1.6-1.5 1.1-.4.6-1.1 1-1.9.9-.4 0-.8-.3-.9-.7-.1-.6-.1-1.2.2-1.8.1-.4.2-.7.3-1.1.1-1.2.1-1.9.6-2.2 0 .5.3.8.7 1 .5 0 1-.1 1.4-.5h.2c.3 0 .5 0 .7.2.2.2.3.5.3.7 0 .3.2.6.3.9.5.5.5.8.5.9-.1.2-.5.4-.9.6zm-9-12c-.1 0-.1 0-.1.1 0 0 0 .1.1.1s.1.1.1.1c.3.4.8.6 1.4.7.5-.1 1-.2 1.5-.6l.6-.3c.1 0 .1-.1.1-.1 0-.1 0-.1-.1-.1-.2.1-.5.2-.7.3-.4.3-.9.5-1.4.5-.5 0-.9-.3-1.2-.6-.1 0-.2-.1-.3-.1z' }],
		],
	},
	macos: {
		viewBox: '0 0 24 24',
		shapes: [
			['path', { d: 'M14.94 5.19A4.38 4.38 0 0 0 16 2a4.44 4.44 0 0 0-3 1.52 4.17 4.17 0 0 0-1 3.09 3.69 3.69 0 0 0 2.94-1.42Zm2.52 7.44a4.51 4.51 0 0 1 2.16-3.81 4.66 4.66 0 0 0-3.66-2c-1.56-.16-3 .91-3.83.91s-2-.89-3.3-.87a4.92 4.92 0 0 0-4.14 2.53C2.93 12.45 4.24 17 6 19.47c.8 1.21 1.8 2.58 3.12 2.53s1.75-.82 3.28-.82 2 .82 3.3.79 2.22-1.24 3.06-2.45a11 11 0 0 0 1.38-2.85 4.41 4.41 0 0 1-2.68-4.04Z' }],
		],
	},
	claude: {
		viewBox: '0 0 24 24',
		color: '#d97757',
		shapes: [
			['path', { d: 'm4.714 15.956 4.718-2.648.079-.23-.08-.128h-.23l-.79-.048-2.695-.073-2.337-.097-2.265-.122-.57-.121-.535-.704.055-.353.48-.321.685.06 1.518.104 2.277.157 1.651.098 2.447.255h.389l.054-.158-.133-.097-.103-.098-2.356-1.596-2.55-1.688-1.336-.972-.722-.491L2 6.223l-.158-1.008.656-.722.88.06.224.061.893.686 1.906 1.476 2.49 1.833.364.304.146-.104.018-.072-.164-.274-1.354-2.446-1.445-2.49-.644-1.032-.17-.619a3 3 0 0 1-.103-.729L6.287.133 6.7 0l.995.134.42.364.619 1.415L9.735 4.14l1.555 3.03.455.898.243.832.09.255h.159V9.01l.127-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.583.28.48.685-.067.444-.286 1.851-.558 2.903-.365 1.942h.213l.243-.242.983-1.306 1.652-2.064.728-.82.85-.904.547-.431h1.032l.759 1.129-.34 1.166-1.063 1.347-.88 1.142-1.263 1.7-.79 1.36.074.11.188-.02 2.853-.606 1.542-.28 1.84-.315.832.388.09.395-.327.807-1.967.486-2.307.462-3.436.813-.043.03.049.061 1.548.146.662.036h1.62l3.018.225.79.522.473.638-.08.485-1.213.62-1.64-.389-3.825-.91-1.31-.329h-.183v.11l1.093 1.068 2.003 1.81 2.508 2.33.127.578-.321.455-.34-.049-2.204-1.657-.85-.747-1.925-1.62h-.127v.17l.443.649 2.343 3.521.122 1.08-.17.353-.607.213-.668-.122-1.372-1.924-1.415-2.168-1.141-1.943-.14.08-.674 7.254-.316.37-.728.28-.607-.461-.322-.747.322-1.476.388-1.924.316-1.53.285-1.9.17-.632-.012-.042-.14.018-1.432 1.967-2.18 2.945-1.724 1.845-.413.164-.716-.37.066-.662.401-.589 2.386-3.036 1.439-1.882.929-1.086-.006-.158h-.055L4.138 18.56l-1.13.146-.485-.456.06-.746.231-.243 1.907-1.312Z' }],
		],
	},
	codex: {
		viewBox: '0 0 512 512',
		shapes: [
			['path', { d: 'M196.4 185.8v-48.6c0-4.1 1.5-7.2 5.1-9.2l97.8-56.3c13.3-7.7 29.2-11.3 45.6-11.3 61.4 0 100.4 47.6 100.4 98.3 0 3.6 0 7.7-.5 11.8l-101.5-59.4c-6.1-3.6-12.3-3.6-18.4 0zm228.3 189.4V259c0-7.2-3.1-12.3-9.2-15.9L287 168.4l42-24.1c3.6-2 6.7-2 10.2 0l97.8 56.4c28.2 16.4 47.1 51.2 47.1 85 0 38.9-23 74.8-59.4 89.6zM166.2 272.8l-42-24.6c-3.6-2-5.1-5.1-5.1-9.2V126.4c0-54.8 42-96.3 98.8-96.3 21.5 0 41.5 7.2 58.4 20l-100.9 58.4c-6.1 3.6-9.2 8.7-9.2 15.9v148.5zm90.4 52.2-60.2-33.8v-71.7l60.2-33.8 60.2 33.8v71.7zm38.7 155.7c-21.5 0-41.5-7.2-58.4-20l100.9-58.4c6.1-3.6 9.2-8.7 9.2-15.9V237.9l42.5 24.6c3.6 2 5.1 5.1 5.1 9.2v112.6c0 54.8-42.5 96.3-99.3 96.3zM173.8 366.5l-97.7-56.3C47.9 293.8 29 259 29 225.2c0-39.4 23.6-74.8 59.9-89.6v116.7c0 7.2 3.1 12.3 9.2 15.9l128 74.2-42 24.1c-3.6 2-6.7 2-10.2 0zm-5.6 84c-57.9 0-100.4-43.5-100.4-97.3 0-4.1.5-8.2 1-12.3l100.9 58.4c6.1 3.6 12.3 3.6 18.4 0l128.5-74.2v48.6c0 4.1-1.5 7.2-5.1 9.2l-97.8 56.3c-13.3 7.7-29.2 11.3-45.6 11.3zm127 60.9c62 0 113.7-44 125.4-102.4 57.3-14.9 94.2-68.6 94.2-123.4 0-35.8-15.4-70.7-43-95.7 2.6-10.8 4.1-21.5 4.1-32.3 0-73.2-59.4-128-128-128-13.8 0-27.1 2-40.4 6.7-23-22.5-54.8-36.9-89.6-36.9-62 0-113.7 44-125.4 102.4-57.3 14.8-94.2 68.6-94.2 123.4 0 35.8 15.4 70.7 43 95.7-2.6 10.8-4.1 21.5-4.1 32.3 0 73.2 59.4 128 128 128 13.8 0 27.1-2 40.4-6.7 23 22.5 54.8 36.9 89.6 36.9' }],
		],
	},
	vibe: {
		viewBox: '1.5 1.5 25 25',
		color: '#fa520f',
		shapes: [
			['path', { d: 'M5.36 5.36H8.81V8.47H5.36ZM19.19 5.36H22.64V8.47H19.19ZM12.27 15.73H15.73V18.84H12.27ZM5.36 15.73H8.81V18.84H5.36ZM19.19 15.73H22.64V18.84H19.19ZM5.36 8.81H12.27V11.93H5.36ZM1.9 19.19H12.27V22.3H1.9ZM15.73 19.19H26.1V22.3H15.73ZM5.36 12.27H22.64V15.38H5.36ZM15.73 8.81H22.64V11.93H15.73Z' }],
		],
	},
	pi: {
		viewBox: '0 0 24 24',
		shapes: [
			['path', { d: 'M3 4.5h18v3.2h-3.6V19.5H14V7.7h-4v11.8H6.6V7.7H3Z' }],
		],
	},
	// three by three dots, the T of them solid
	tailscale: {
		viewBox: '0 0 24 24',
		shapes: [4, 12, 20].flatMap((cy) =>
			[4, 12, 20].map((cx) => ['circle', { cx, cy, r: 3, opacity: cy === 12 || (cy === 20 && cx === 12) ? 1 : 0.35 }])
		),
	},
	antigravity: {
		viewBox: '0 0 36 36',
		shapes: [['image', { width: 36, height: 36, href: 'data:image/png;base64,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' }]],
	},
	trame: {
		viewBox: '0 0 128 128',
		shapes: [
			['rect', { width: 128, height: 128, rx: 30, fill: '#c98a63' }],
			['rect', { x: 30, y: 40, width: 68, height: 16, rx: 8, fill: '#2b1f17' }],
			['rect', { x: 58, y: 26, width: 16, height: 70, rx: 8, fill: '#5a4130' }],
		],
	},
	webhook: {
		viewBox: '0 0 24 24',
		line: true,
		shapes: [
			['path', { d: 'M18 16.98h-5.99c-1.1 0-1.95.94-2.48 1.9A4 4 0 0 1 2 17c.01-.7.2-1.4.57-2' }],
			['path', { d: 'm6 17 3.13-5.78c.53-.97.1-2.18-.5-3.1a4 4 0 1 1 6.89-4.06' }],
			['path', { d: 'm12 6 3.13 5.73C15.66 12.7 16.9 13 18 13a4 4 0 0 1 0 8' }],
		],
	},
	monitor: {
		viewBox: '0 0 24 24',
		line: true,
		shapes: [
			['rect', { width: '20', height: '14', x: '2', y: '3', rx: '2' }],
			['line', { x1: '8', x2: '16', y1: '21', y2: '21' }],
			['line', { x1: '12', x2: '12', y1: '17', y2: '21' }],
		],
	},
	bot: {
		viewBox: '0 0 24 24',
		line: true,
		shapes: [
			['path', { d: 'M12 8V4H8' }],
			['rect', { width: '16', height: '12', x: '4', y: '8', rx: '2' }],
			['path', { d: 'M2 14h2' }],
			['path', { d: 'M20 14h2' }],
			['path', { d: 'M15 13v2' }],
			['path', { d: 'M9 13v2' }],
		],
	},
	globe: {
		viewBox: '0 0 24 24',
		line: true,
		shapes: [
			['circle', { cx: '12', cy: '12', r: '10' }],
			['path', { d: 'M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20' }],
			['path', { d: 'M2 12h20' }],
		],
	},
	power: {
		viewBox: '0 0 24 24',
		line: true,
		shapes: [
			['path', { d: 'M12 2v10' }],
			['path', { d: 'M18.4 6.6a9 9 0 1 1-12.77.04' }],
		],
	},
	'key-round': {
		viewBox: '0 0 24 24',
		line: true,
		shapes: [
			['path', { d: 'M2.586 17.414A2 2 0 0 0 2 18.828V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.172a2 2 0 0 0 1.414-.586l.814-.814a6.5 6.5 0 1 0-4-4z' }],
			['circle', { cx: '16.5', cy: '7.5', r: '.5', fill: 'currentColor' }],
		],
	},
	copy: {
		viewBox: '0 0 24 24',
		line: true,
		shapes: [
			['rect', { width: '14', height: '14', x: '8', y: '8', rx: '2', ry: '2' }],
			['path', { d: 'M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2' }],
		],
	},
	funnel: {
		viewBox: '0 0 24 24',
		line: true,
		shapes: [
			['path', { d: 'M10 20a1 1 0 0 0 .553.895l2 1A1 1 0 0 0 14 21v-7a2 2 0 0 1 .517-1.341L21.74 4.67A1 1 0 0 0 21 3H3a1 1 0 0 0-.742 1.67l7.225 7.989A2 2 0 0 1 10 14z' }],
		],
	},
	play: {
		viewBox: '0 0 24 24',
		line: true,
		shapes: [
			['path', { d: 'M5 5a2 2 0 0 1 3.008-1.728l11.997 6.998a2 2 0 0 1 .003 3.458l-12 7A2 2 0 0 1 5 19z' }],
		],
	},
	laptop: {
		viewBox: '0 0 24 24',
		line: true,
		shapes: [
			['path', { d: 'M18 5a2 2 0 0 1 2 2v8.526a2 2 0 0 0 .212.897l1.068 2.127a1 1 0 0 1-.9 1.45H3.62a1 1 0 0 1-.9-1.45l1.068-2.127A2 2 0 0 0 4 15.526V7a2 2 0 0 1 2-2z' }],
			['path', { d: 'M20.054 15.987H3.946' }],
		],
	},
	server: {
		viewBox: '0 0 24 24',
		line: true,
		shapes: [
			['rect', { width: '20', height: '8', x: '2', y: '2', rx: '2', ry: '2' }],
			['rect', { width: '20', height: '8', x: '2', y: '14', rx: '2', ry: '2' }],
			['line', { x1: '6', x2: '6.01', y1: '6', y2: '6' }],
			['line', { x1: '6', x2: '6.01', y1: '18', y2: '18' }],
		],
	},
	database: {
		viewBox: '0 0 24 24',
		line: true,
		shapes: [
			['ellipse', { cx: '12', cy: '5', rx: '9', ry: '3' }],
			['path', { d: 'M3 5v14a9 3 0 0 0 18 0V5' }],
			['path', { d: 'M3 12a9 3 0 0 0 18 0' }],
		],
	},
	clock: {
		viewBox: '0 0 24 24',
		line: true,
		shapes: [
			['circle', { cx: '12', cy: '12', r: '10' }],
			['path', { d: 'M12 6v6l4 2' }],
		],
	},
	send: {
		viewBox: '0 0 24 24',
		line: true,
		shapes: [
			['path', { d: 'M10.03 15.76a3 3 0 0 0-1.8-1.8l-5.71-2.08a1 1 0 0 1 .1-1.8l17-7a1 1 0 0 1 1.3 1.3l-7 17a1 1 0 0 1-1.86-.04z' }],
			['path', { d: 'M20.7 3.3 9.34 14.66' }],
		],
	},
	folder: {
		viewBox: '0 0 24 24',
		line: true,
		shapes: [
			['path', { d: 'M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z' }],
		],
	},
	'shield-check': {
		viewBox: '0 0 24 24',
		line: true,
		shapes: [
			['path', { d: 'M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z' }],
			['path', { d: 'm9 12 2 2 4-4' }],
		],
	},
	users: {
		viewBox: '0 0 24 24',
		line: true,
		shapes: [
			['path', { d: 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2' }],
			['path', { d: 'M16 3.128a4 4 0 0 1 0 7.744' }],
			['path', { d: 'M22 21v-2a4 4 0 0 0-3-3.87' }],
			['circle', { cx: '9', cy: '7', r: '4' }],
		],
	},
	package: {
		viewBox: '0 0 24 24',
		line: true,
		shapes: [
			['path', { d: 'M11 21.73a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73z' }],
			['path', { d: 'M12 22V12' }],
			['polyline', { points: '3.29 7 12 12 20.71 7' }],
			['path', { d: 'm7.5 4.27 9 5.15' }],
		],
	},
	image: {
		viewBox: '0 0 24 24',
		line: true,
		shapes: [
			['rect', { width: '18', height: '18', x: '3', y: '3', rx: '2', ry: '2' }],
			['circle', { cx: '9', cy: '9', r: '2' }],
			['path', { d: 'm21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21' }],
		],
	},
	eye: {
		viewBox: '0 0 24 24',
		line: true,
		shapes: [
			['path', { d: 'M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0' }],
			['circle', { cx: '12', cy: '12', r: '3' }],
		],
	},
};

const NAMES = [
	[/\bGitHub\b/, 'github'],
	[/\bGitLab\b/, 'gitlab'],
	[/\bTailscale\b/, 'tailscale'],
	[/\bSlack\b/, 'slack'],
	[/\bTelegram\b/, 'telegram'],
	[/\bClaude Code\b/, 'claude'],
	[/\bCodex\b/, 'codex'],
	[/\bAntigravity\b/, 'antigravity'],
	[/\bVibe\b/, 'vibe'],
	[/^Pi\b/, 'pi'],
	[/\bLinux\b/, 'linux'],
	[/\bmacOS\b/, 'macos'],
	[/^(through your )?hub\.?$/i, 'trame'],
	[/^Generic$/, 'webhook'],
];

/** The logo of the product a short label names first, if any. */
export function logoFor(label) {
	const found = NAMES.map(([re, name]) => [label.trim().search(re), name]).filter(([at]) => at >= 0);
	return found.sort((a, b) => a[0] - b[0])[0]?.[1];
}

/** What an `<svg>` of the icon needs: its attributes and its shapes. */
export function iconSvg(name) {
	const { viewBox, color, line, shapes } = ICONS[name];
	return { viewBox, class: line ? 'logo line' : 'logo', style: color && `color:${color}`, shapes };
}

/** The icon as a hast element. */
export function iconNode(name) {
	const { shapes, class: className, style, viewBox } = iconSvg(name);
	return {
		type: 'element',
		tagName: 'svg',
		properties: { viewBox, className: className.split(' '), ariaHidden: 'true', ...(style && { style }) },
		children: shapes.map(([tagName, properties]) => ({ type: 'element', tagName, properties, children: [] })),
	};
}
