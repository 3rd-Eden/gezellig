const form = document.querySelector("#conditions");
const share = document.querySelector("#share");
const fields = {
	allowance: ["available", "capped", "unknown"],
	key: ["off", "active", "expired"],
	client: ["editor", "codex"],
};
const sleeve = document.querySelector("#sleeve-art");
const download = document.querySelector("#download-sleeve");
const fallback = document.querySelector("#media-fallback");
const soundToggle = document.querySelector("#sound-toggle");
let soundEnabled = false;
let playing;

if (location.protocol === "file:") {
	download.removeAttribute("download");
	download.textContent = "Open cover to save ↗";
}

function stopSound() {
	if (!playing) return;
	playing.pause();
	playing.currentTime = 0;
	playing = undefined;
}

function playSound(provider) {
	stopSound();
	if (!soundEnabled) return;
	playing = new Audio(`./assets/sounds/${provider}.mp3`);
	playing.play().catch(function ignorePlaybackFailure() {});
}

function currentProvider() {
	return document.querySelector(".signal-path .on").dataset.deck;
}

sleeve.addEventListener("error", function showMissingSleeve() {
	sleeve.hidden = true;
	download.hidden = true;
	fallback.hidden = false;
});
sleeve.addEventListener("load", function showLoadedSleeve() {
	sleeve.hidden = false;
	download.hidden = false;
	fallback.hidden = true;
});
if (sleeve.complete && !sleeve.naturalWidth) {
	sleeve.hidden = true;
	download.hidden = true;
	fallback.hidden = false;
}
soundToggle.hidden = false;
soundToggle.addEventListener("click", function toggleSound() {
	soundEnabled = !soundEnabled;
	soundToggle.setAttribute("aria-pressed", String(soundEnabled));
	soundToggle.textContent = soundEnabled ? "Sound on" : "Sound off";
	if (soundEnabled) playSound(currentProvider());
	else stopSound();
});
window.addEventListener("pagehide", stopSound);

if (form && share) {
	function restoreExample() {
		if (!location.hash.startsWith("#route?")) return;
		form.reset();
		const params = new URLSearchParams(location.hash.slice(7));
		for (const [name, values] of Object.entries(fields)) {
			const value = params.get(name);
			if (values.includes(value)) {
				form.elements[name].value = value;
			}
		}
	}

	function showExample() {
		const data = new FormData(form);
		const allowance = data.get("allowance");
		const key = data.get("key");
		const client = data.get("client");
		let model;
		let account;
		let reason;
		let billing;

		if (allowance === "available") {
			model = "codex/gpt-6.3-astra";
			account = "Codex subscription";
			reason =
				"Codex has confirmed included allowance and is first in this sample route.";
			billing =
				"Included allowance is available. Check the provider’s paid overage setting.";
		} else if (
			allowance === "capped" &&
			key === "active" &&
			client === "editor"
		) {
			model = "openai/gpt-6.3-astra";
			account = "Dedicated OpenAI API key";
			reason =
				"Codex has a confirmed cap. This compatible editor can use the active local estimate.";
			billing =
				"OpenAI can charge your paid balance once free credits run out.";
		} else {
			model = "grok/grok-4.7";
			account = "Grok subscription";
			reason =
				allowance === "unknown"
					? "Codex allowance is unknown, so the sample skips it even with API opt-in."
					: client === "codex"
						? "Codex clients cannot use this API fallback. The sample continues to Grok."
						: key === "expired"
							? "The local OpenAI estimate has expired. The sample continues to Grok."
							: "OpenAI API access is off. The sample continues to Grok.";
			billing =
				"This sample assumes available Grok allowance. Check paid overage with the provider.";
		}

		for (const deck of document.querySelectorAll("[data-deck]")) {
			deck.classList.toggle("on", model.startsWith(deck.dataset.deck + "/"));
		}
		const provider = currentProvider();
		const path = `./assets/sleeves/${provider}.png`;
		const name = { codex: "Codex", openai: "OpenAI", grok: "Grok" }[provider];
		document.querySelector("#sleeve-name").textContent = `${name} edition`;
		sleeve.alt = `${name} illustrated record sleeve`;
		if (sleeve.getAttribute("src") !== path) {
			sleeve.hidden = false;
			download.hidden = false;
			fallback.hidden = true;
			sleeve.src = path;
			download.href = path;
			if (location.protocol !== "file:") download.download = `gezellig-${provider}.png`;
		}
		document.querySelector("#model").textContent = model;
		document.querySelector("#account").textContent = account;
		document.querySelector("#reason").textContent = reason;
		document.querySelector("#billing").textContent = billing;
		const params = new URLSearchParams();
		for (const name of Object.keys(fields)) params.set(name, data.get(name));
		share.href = "#route?" + params.toString();
	}

	restoreExample();
	showExample();
	if (location.hash.startsWith("#route?"))
		document.querySelector("#route").scrollIntoView();
	document
		.querySelector(".hero-cta")
		.addEventListener("click", function tripCap(event) {
			event.preventDefault();
			form.elements.allowance.value = "capped";
			showExample();
			playSound(currentProvider());
			document.querySelector(".result").classList.add("signal");
			document.querySelector(".workbench").scrollIntoView();
		});
	form.addEventListener("change", function changeExample() {
		showExample();
		playSound(currentProvider());
		const result = document.querySelector(".result");
		result.classList.remove("signal");
		void result.offsetWidth;
		result.classList.add("signal");
	});
	window.addEventListener("hashchange", function restoreSharedExample() {
		restoreExample();
		showExample();
	});
}

document.documentElement.classList.add("enhanced");
for (const button of document.querySelectorAll(".copy")) {
	button.addEventListener("click", async function copyCommand() {
		const text = button.parentElement.querySelector("code").textContent;
		const status = button.closest(".step").querySelector(".copy-status");
		try {
			await navigator.clipboard.writeText(text);
		} catch {
			const selection = window.getSelection();
			const range = document.createRange();
			range.selectNodeContents(button.parentElement.querySelector("code"));
			selection.removeAllRanges();
			selection.addRange(range);
			status.textContent =
				"Command selected. Use your keyboard’s copy shortcut.";

			return;
		}
		status.textContent = "Command copied.";
	});
}
