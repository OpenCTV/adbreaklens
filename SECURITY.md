# Security policy

Report a vulnerability privately: use "Report a vulnerability" on the Security tab, or write to prashant@openctv.org. Please do not open a public issue for it. Include the output of `adbreaklens --version`, what you did, what happened, and a small manifest that shows it. Only the latest release is supported.

Manifests are untrusted input, so these are the places to look:

- **Reading.** No manifest, cue or media file should crash the checker, run code, or use unbounded memory.
- **Loading.** The README section "Manifests you do not trust" lists which addresses and files the command may open. A way around those limits is a vulnerability.
- **Reports.** Text from a manifest must stay text in the page, the terminal and a pasted report.

The checker sends manifests and findings nowhere. A finding you disagree with is an ordinary issue.
