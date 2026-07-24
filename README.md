# wonrax's dotfiles

Nix configuration for my NixOS machines and Macs, plus a few things I build for myself.

| Path | What's in it |
| --- | --- |
| `hosts/` | One entry per machine. `hosts/default.nix` lists them all. |
| `profiles/` | What a type of machine gets: `desktop`, `personal`, `server`, `mac`, and `home` for Home Manager. |
| `features/` | One folder per feature, with a module for each place it configures: `nixos.nix`, `darwin.nix`, `home.nix`. |
| `lib/` | `mkHost`, which builds every machine, and the deploy-rs setup. |
| `pkgs/` | Packages that aren't in nixpkgs, and the overlay. |
| `.config/` | Config files that are linked rather than generated, so edits apply without a switch. |
| `agentflow/` | A project with its own README. |

The repository has to be cloned to `~/.dotfiles`, since the links into `.config/` point there.

## Adding things

A feature that only one machine uses can stay in that machine's folder. Once a second machine or a
second platform needs it, move it to `features/` and import it from a profile or from the hosts.
Options that I define are all under `dotfiles.*`.

Web apps in containers go through `dotfiles.containerApps`. The comment at the top of
`features/container-apps/nixos.nix` has an example.

## Applying

On NixOS:

```nu
nh os switch
```

On macOS, with [Determinate Nix](https://github.com/DeterminateSystems/nix-installer) installed:

```nu
sudo darwin-rebuild switch --flake ~/.dotfiles
```

The servers are deployed from another machine:

```nu
nix run .#deploy-pumpkin
nix run .#deploy-yorgos
```

The work laptop is built from a repository of its own, which extends `hosts/wsl` through `lib.mkWsl`.

## Checking

`nix fmt` formats the Nix files. The container module has a test that runs in virtual machines:

```nu
nix build .#checks.x86_64-linux.container-apps
```

## Secrets

Servers read their secrets from 1Password through [opnix](https://github.com/brizzbuzz/opnix), with a
service account token in `/etc/opnix-token`. Modules refer to them as `op://host-<name>/<item>/<field>`.

`nix.nu` has commands to build and flash pumpkin's SD card. Copy `pi-secrets.nix.template` to
`pi-secrets.nix` and fill it in first.
