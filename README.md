# Runvia helper

The program that runs on your computer so the Runvia app can start and answer Claude Code and Codex tasks. It works on a Mac, on Ubuntu 22.04 or 24.04 with a desktop, and on Windows 11. Ubuntu and Windows have not yet been tried on a real computer.

This repository is built from `runvia`. Change the code there, not here.

## You need

- A Mac, an Ubuntu 22.04 or 24.04 computer with a desktop, or a Windows 11 computer, with Node 22.18 or newer. Ubuntu's own Node is too old: get Node from nodejs.org.
- Claude Code signed in on this computer. Windows needs Claude Code, since Codex is refused there. Codex is optional on Mac and Ubuntu.
- A Runvia account, signed in on your phone or the web

## Open a terminal

- Mac: press Command and Space, type Terminal, press Enter.
- Ubuntu: press Ctrl, Alt and T together.
- Windows: open the Start menu, type `cmd`, and open Command Prompt. Use Command Prompt, not PowerShell, because PowerShell may block `npm`.

## Get the helper folder

1. Download the `runvia-helper` repository from GitHub (its Code button, then Download ZIP), and unzip it.
2. In the terminal, go into that folder: `cd` followed by its path, for example `cd Downloads/runvia-helper` on Mac and Ubuntu, or `cd Downloads\runvia-helper` on Windows.

## Start

1. `npm install`
2. Copy `.env.example` to `.env` and fill in your values. On Mac and Ubuntu: `cp .env.example .env`. On Windows: `copy .env.example .env`. Take out the `RUNVIA_MAIN_FOLDER` line to be asked instead. On Windows, write the `RUNVIA_MAIN_FOLDER` path without quotes.
3. `npm start`
4. Type the code the app shows. Keep the window open: the app shows the computer as offline 90 seconds after it stops. To connect a second computer, press "Connect another computer" on Home in the app and type the new code it shows.

The helper keeps its sign-in and settings in `~/.runvia/`. On Windows that is your user folder, such as `C:\Users\you\.runvia\`. On Windows the sign-in file is protected by your private Windows user folder only.

Codex tasks are refused on Windows for now, because its sandbox cannot be verified there. Only Claude Code works on Windows. On Ubuntu, if Codex's sandbox check fails, Codex is refused and Claude Code still works.
