# NightDaemon Architecture

## Overview
NightDaemon is a 3-agent "Tech Debt & Security Night Crew" for Node.js projects, running on Omega.

## Agent Roles
- **Scout**: Monitors for technical debt/security (via SonarQube or local ESLint).
- **Patch**: Applies fixes on `night-shift/<date>` branches.
- **Brief**: Generates the `runs/morning-report.html`.

## Setup
1. Copy `.env.example` to `.env`.
2. Configure environment variables.
3. Run with `npm start`.

## Development/Test
To test crash-recovery, interrupt the process during an item fix and observe `runs/state.json` on restart.