# Runvia helper

The program that runs on your Mac so the Runvia app can start and answer Claude Code and Codex tasks.

This repository is built from `runvia`. Change the code there, not here.

## You need

- A Mac with Node 22.18 or newer
- Claude Code, Codex, or both, signed in on this Mac
- A Runvia account, signed in on your phone or the web

## Start

1. `npm install`
2. Copy `.env.example` to `.env` and fill in your values. Take out the `RUNVIA_MAIN_FOLDER` line to be asked instead.
3. `npm start`
4. Type the code the app shows. Keep the window open: the app shows the Mac as offline 90 seconds after it stops.

The helper keeps its sign-in and settings in `~/.runvia/`.
