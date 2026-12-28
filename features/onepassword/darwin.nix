# The 1Password app on macOS. Its SSH agent has to be turned on by hand, in Settings -> Developer.
{ pkgs, user, ... }:
{
  environment.systemPackages = [ pkgs._1password-gui ];

  home-manager.users.${user.username}.dotfiles.onepassword = {
    agentSocket = "/Users/${user.username}/Library/Group Containers/2BUA8C4S2C.com.1password/t/agent.sock";
    signer = "${pkgs._1password-gui}/Applications/1Password.app/Contents/MacOS/op-ssh-sign";
  };
}
