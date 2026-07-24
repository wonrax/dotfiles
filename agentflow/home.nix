# Home Manager side of agentflow, imported only by the modules that run the
# daemon (darwin.nix and nixos.nix beside this file): the skill that teaches
# agents to dispatch to it.
# Linked live from the checkout, so editing agentflow/skill needs no switch.
{ config, ... }:
{
  dotfiles.extraSkills.agentflow = "${config.home.homeDirectory}/.dotfiles/agentflow/skill";
}
