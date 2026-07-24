# The instructions and skills that coding agents share, linked into the config directory of every tool.
# They live in .config/agents.
{
  config,
  lib,
  pkgs,
  ...
}:
let
  inherit (config.lib.dotfiles) link;

  instructions = link ".config/agents/AGENTS.md";

  # Skills are linked one by one rather than as a whole directory, so that packaged skills can be next to
  # our own. Claude needs this anyway: it syncs cloud skills into ~/.claude/skills/synced, so that
  # directory has to stay a real one outside the repo. A new skill in the repo shows up after the next
  # switch.
  ownSkills = lib.mapAttrs (name: _: link ".config/agents/skills/${name}") (
    lib.filterAttrs (_: type: type == "directory") (builtins.readDir ../../.config/agents/skills)
  );
  packagedSkills = {
    # The same release as the binary, see pkgs/jj-musubi.nix
    jj-musubi.source = "${pkgs.jj-musubi}/share/jj-musubi/skills/jj-musubi";
  };
  extraSkills = lib.mapAttrs (_: path: {
    source = config.lib.file.mkOutOfStoreSymlink path;
    recursive = true;
  }) config.dotfiles.extraSkills;

  skillsIn =
    directory:
    lib.mapAttrs' (name: lib.nameValuePair "${directory}/${name}") (
      ownSkills // packagedSkills // extraSkills
    );
in
{
  # Skills that belong to something only some hosts run (agentflow) live beside that thing and are
  # registered by its module, so a host without it never sees the skill.
  options.dotfiles.extraSkills = lib.mkOption {
    type = lib.types.attrsOf lib.types.str;
    default = { };
    description = "Skill name -> absolute path of a skill directory, linked live like .config/agents/skills.";
  };

  config = {
    home.file = lib.mkMerge [
      {
        ".agents/AGENTS.md" = instructions;
        ".claude/CLAUDE.md" = instructions;
        ".codex/AGENTS.md" = instructions;
        ".dsh/AGENTS.md" = instructions;
        ".gemini/GEMINI.md" = instructions;
      }
      (skillsIn ".agents/skills")
      (skillsIn ".claude/skills")
      (skillsIn ".dsh/skills")
      (skillsIn ".gemini/config/skills")
    ];

    xdg.configFile = lib.mkMerge [
      { "opencode/AGENTS.md" = instructions; }
      (skillsIn "opencode/skills")
    ];

    # These skills dirs used to be single links into the repo. Home Manager
    # doesn't clean such a link up when the new generation turns the path into a
    # directory: it keeps it and writes the new per-skill links *through* it,
    # into .config/agents/skills. Drop the old links first. Only links into a
    # home-manager-files generation are touched. Safe to delete once every
    # machine has switched past this.
    home.activation.unlinkOldSkillDirs =
      lib.hm.dag.entryBetween [ "linkGeneration" ] [ "writeBoundary" ]
        ''
          for dir in .claude/skills .agents/skills .dsh/skills .config/opencode/skills; do
            path="$HOME/$dir"
            if [ -L "$path" ] && [[ "$(readlink "$path")" == /nix/store/*-home-manager-files/* ]]; then
              run rm $VERBOSE_ARG "$path"
            fi
          done
        '';
  };
}
