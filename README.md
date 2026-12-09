# SelectMessages

A [Vencord](https://vencord.dev) plugin to select several messages and copy them as a transcript or export them with their attachments.

<!-- TODO: screenshot -->

## Usage

- Start selecting from the chat bar button, a message's context menu, or <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>C</kbd>
- Click to select, <kbd>Ctrl</kbd>+click to add, <kbd>Shift</kbd>+click to select a range
- <kbd>Ctrl</kbd>+click an embed to include or exclude it
- <kbd>Ctrl</kbd>+<kbd>C</kbd> copies the transcript, <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>C</kbd> exports it as HTML, JSON or Markdown
- <kbd>Esc</kbd> clears the selection, or exits

## Installation

Desktop only. You need a [Vencord build from source](https://docs.vencord.dev/installing/); see [installing custom plugins](https://docs.vencord.dev/installing/custom-plugins/).

Clone this repository into `src/userplugins`, keeping the `.desktop` suffix on the folder name, then rebuild:

```sh
cd src/userplugins
git clone <repository url> selectMessages.desktop
cd ../..
pnpm build
```

## License

[MIT](LICENSE)
