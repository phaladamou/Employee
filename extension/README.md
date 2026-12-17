# Employee Chrome Bridge

Employee talks to Chrome through this extension instead of piloting it:
no simulated mouse or keyboard, no screenshots to find tabs, no closing
or relaunching Chrome, no debugging port to force.

## Install (once)

1. Open `chrome://extensions` in Chrome.
2. Enable **Developer mode** (top right).
3. Click **Load unpacked**.
4. Select this `extension` folder.
5. Leave Chrome open as usual.

## How it works

The extension connects to Employee on `ws://127.0.0.1:17891` (this
machine only, nothing leaves it). Employee can ask Chrome to:

- list its open tabs,
- activate the tab matching a word (for example "gmail"),
- open a page, reusing the matching tab when one is already open.

Chrome executes and answers. If the extension is not installed or
Chrome is closed, Employee says so plainly and stops — it never falls
back to closing, relaunching, or clicking through Chrome.
