{ user, ... }:
{
  imports = [ ../profiles/mac.nix ];

  system.stateVersion = 7;
  home-manager.users.${user.username}.home.stateVersion = "26.05";
}
