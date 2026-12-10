# Lancer System for FoundryVTT

A Foundry VTT system for the [Lancer RPG](https://massif-press.itch.io/corebook-pdf) by [Massif Press](https://massif-press.itch.io/).

> [!IMPORTANT]
> **This is an unofficial fork that runs Lancer on Foundry VTT v14.** It is not affiliated with, endorsed by or
> supported by the upstream project, [Eranziel/foundryvtt-lancer](https://github.com/Eranziel/foundryvtt-lancer).
> Please don't report problems with this fork to upstream. Open an issue here instead.

## About this fork

### Why it exists

Upstream Lancer supports Foundry v13 only. Its v14 work is still in open draft pull requests, and several community
v14 ports have stalled as separate forks. This fork started by collecting the best of that work into one installable
system. It has since grown into a system of its own: it keeps working as Foundry v14 updates arrive, and it adds the
features and automation that real play at the table shows are missing.

Goals, in order:

1. **A working Lancer on Foundry v14.** Sheets, flows, automation, combat and COMP/CON import should behave at least
   as well as they do upstream on v13.
2. **Automate more of the game.** New features are added as actual sessions reveal what gets in the way. So far this
   includes cover from regions, deployables and mines placed and triggered on the map, structure and overheat
   checks resolved in chat, NPC and frame feature automation, range warnings, movement colouring by Speed and Boost,
   player-visible deployment zones and popcorn initiative prompts.
3. **Stay mergeable with upstream where practical.** Upstream fixes should still be easy to bring in, so changes
   to existing code are kept focused, and new features are added alongside it where they can be. This fork no longer
   aims to be a minimal patch on upstream, though, and switching back once upstream ships v14 means losing the
   additions.
4. **Agent-friendly helpers (planned).** Small, documented functions for building NPCs from class, template and tier,
   and for assembling encounters. External tools such as MCP servers can then build Lancer content without guessing
   at the data model.

### Related tools

- [foundryvtt-mcp](https://github.com/Maselkov/foundryvtt-mcp) (fork of
  [G33ks/foundryvtt-mcp](https://github.com/G33ks/foundryvtt-mcp)): an MCP server that lets an AI assistant such as
  Claude read and run a Foundry world, verified on v14. It is not Lancer-specific, but it is the MCP server the
  planned agent helpers above are meant for. Releases are on the
  [fork's releases page](https://github.com/Maselkov/foundryvtt-mcp/releases).

### Status

Early. It targets Foundry v14 only (minimum and verified 14, tested on 14.370). An automated smoke suite, run locally
before releases, checks sheets, content import, structure and overheat, chat visibility, combat and attack areas (see
[Smoke tests](#smoke-tests)). It has not yet been played through end to end in a real campaign, so back up your worlds
before installing it.

Known gaps:

- Actor and item sheets still use Foundry's older Application framework. That works on v14, but must be migrated
  before Foundry v16 removes it.
- The Foundry type definitions (fvtt-types) have no v14 release, so a few v14 APIs are not type-checked.

### Installing

In Foundry's **Install System** dialog, paste this manifest URL:

```
https://github.com/Maselkov/foundryvtt-lancer/releases/latest/download/system.json
```

The system id is still `lancer`, so existing worlds keep working, and so do the modules listed under
[Modules](#modules). Updates come from this fork's
releases, not from Foundry's package listing. To go back to upstream, uninstall this fork and install Lancer from the
Foundry system browser on a v13 server.

### Modules

Lancer modules made for v13 may not work on v14. These work with this fork on Foundry v14. All but LANCER QoL are tested
on Foundry 14.370 by the smoke suite:

| Module                                                                             | Version     | Install from                                                                                                | Notes                                                                                                                                                                                                                   |
| ---------------------------------------------------------------------------------- | ----------- | ----------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Lancer Alternative Sheets](https://github.com/annoyedb/lancer-alternative-sheets) | 1.5.7-v14.1 | [This v14 fork](https://github.com/Maselkov/lancer-alternative-sheets/releases/latest/download/module.json) | Upstream 1.5.7 unchanged, with the manifest marked verified for v14 so Foundry shows no compatibility warning.                                                                                                          |
| [Lancer Weapon FX](https://github.com/Z3nner/lancer-weapon-fx)                     | 2.4.1       | [This v14 fork](https://github.com/Maselkov/lancer-weapon-fx/releases/latest/download/module.json)          | Fixes a crash when the acting token is not on the map, the broken _Import Custom Effects_ dialog, effects blocked as unapproved macros on Foundry 14.371, and v14 deprecations. Needs Sequencer, socketlib and JB2A.    |
| [LANCER QoL](https://gitlab.com/csmcfarland/csm-lancer-qol)                        | 3.0.1-v14.1 | [This v14 fork](https://github.com/Maselkov/csm-lancer-qol/releases/latest/download/module.json)            | Lifts the v13 cap, fixes Engaged automation on square and hex grids, Custom Paint Job chat cards and timed effect expiry on v14. Needs Token Magic FX, Sequencer, libWrapper and socketlib. Not in the smoke suite yet. |
| [Sequencer](https://github.com/fantasycalendar/FoundryVTT-Sequencer)               | 4.3.1       | Upstream                                                                                                    | Verified for v14 by its author.                                                                                                                                                                                         |
| [socketlib](https://github.com/farling42/foundryvtt-socketlib)                     | 1.1.4       | Upstream                                                                                                    | Verified for v14 by its author.                                                                                                                                                                                         |

Weapon FX's effects were tested without the JB2A asset pack, so the tests confirm the effects trigger, not how they
look.

### Where the v14 work comes from

This fork is built on community work, much of it written with AI assistance:

- [binarydesu](https://github.com/binarydesu/foundryvtt-lancer): the core v14 port, covering active effects, chat
  cards, roll modes, the ProseMirror editor and COMP/CON v3 content packs
- [Cassidy Prather](https://github.com/CassidyPrather/foundryvtt-lancer): attack templates as v14 Regions, and a set of
  upstream bug fixes
- [ArkaneXIV](https://github.com/ArkaneXIV/foundryvtt-lancer): combat turn events, context menus and NPC data
  migrations
- [fishsound](https://github.com/fishsound/foundryvtt-lancer): the Help button and combat tracker labels
- jhin, and upstream's [BoltsJ](https://github.com/Eranziel/foundryvtt-lancer/pull/948): early v14 groundwork

### Contributing

Issues and pull requests are welcome here. AI-assisted contributions are accepted, but please say so in the pull
request, and make sure you have tested the change in a v14 world.

Upstream has its own contribution rules, including a strict policy on AI-generated code (see its
[README](https://github.com/Eranziel/foundryvtt-lancer#contributing)). Don't submit this fork's code upstream unless it
meets those rules.

## Attribution and Acknowledgements

This project incorporates several resources and open source software (either in part or in whole). Without these, this project would be much poorer, and might not even exist in the first place. A huge thank you to all those who use their time and skills to enrich the world with their creations!

- [Comp/Con](https://compcon.app), the incredible companion app for Lancer, created by beeftime and ari. ([Github](https://github.com/massif-press/compcon))
- Comp/Con icons, created by megane.
- Icons from the Lancer community, Font Awesome, and Game-icons.net - see [Icon Attributions](public/assets/icons/_ATTRIBUTION.md).
- [lancer-data](https://github.com/massif-press/lancer-data), a JSON library of Lancer content.
- [Foundry Project Creator](https://gitlab.com/foundry-projects/foundry-pc) by NickEast, without which this project would have taken much longer to find its feet!
- [Material Design Icons](https://materialdesignicons.com/), open source community-led iconography.

Additionally, a huge thank you and shout out to Animu36, Staubz, and Grygon for their help getting the alpha release brought up to speed and out the door!

## Setup and FAQ

Please see [our wiki](https://github.com/Eranziel/foundryvtt-lancer/wiki) for guides and commonly asked questions.

## System Installation

For this fork, see [Installing](#installing) above. The upstream system (Foundry v13) can be found by searching for
Lancer in the Foundry system browser.

## Developer Resources

### Smoke tests

`npm run smoke` builds the system, starts a throwaway Foundry server in Docker (reachable only from this machine),
creates a fresh world, installs the modules from `tests/smoke/modules.json`, and runs a Playwright suite against it
with your system Chromium. It needs `tests/smoke/.env` with your foundryvtt.com `FOUNDRY_USERNAME` and
`FOUNDRY_PASSWORD` (gitignored), and on the very first run you accept Foundry's license once in the browser.

- `npm run smoke -- --keep` leaves Foundry running at http://127.0.0.1:30100 afterwards
- `SMOKE_FOUNDRY_VERSION=14.369 npm run smoke` tests another Foundry build
- `SMOKE_MODULES=none npm run smoke` runs without modules; `SMOKE_MODULE_PATHS=id=/path/to/build` tests a local module
  build

Failures save a screenshot and trace under `tests/smoke/results/`, and Foundry deprecation warnings are collected in
`tests/smoke/results/deprecations.txt`.

[Setting up a development environment](https://github.com/Eranziel/foundryvtt-lancer/wiki/Development-Setup)

How to use [Flows](docs/flow_api.md) to modify Lancer system automation.

## Legal

"Lancer for FoundryVTT" is not an official _Lancer_ product; it is a third party work, and is not affiliated with Massif Press. "Lancer for FoundryVTT" is published via the _Lancer_ Third Party License.

_Lancer_ is copyright Massif Press.
