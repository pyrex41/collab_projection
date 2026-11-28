# NixOS machine test for CollabCanvas under real kernel crashes, network partitions, and netem loss.
# Evaluates on any host; runs on x86_64-linux / aarch64-linux with KVM:
#   nix build .#checks.x86_64-linux.collab-vm -L
{ pkgs, src }:
pkgs.testers.runNixOSTest {
  name = "collab-canvas-vm";
  nodes = {
    server = { pkgs, ... }: {
      networking.firewall.allowedTCPPorts = [ 3000 ];
      environment.systemPackages = [ pkgs.nodejs_24 pkgs.iproute2 pkgs.iptables pkgs.curl ];
      boot.kernelModules = [ "sch_netem" ];
      systemd.services.collab-canvas = {
        description = "CollabCanvas Futamura WASM Server";
        wantedBy = [ "multi-user.target" ];
        after = [ "network.target" ];
        environment = {
          PORT = "3000";
          NODE_ENV = "production";
          SESSION_SECRET = "nixos-vm-test-secret";
        };
        serviceConfig = {
          ExecStart = "${pkgs.nodejs_24}/bin/node ${src}/server/index.js";
          WorkingDirectory = "${src}";
          StateDirectory = "collab-canvas";
          Restart = "always";
          RestartSec = "100ms";
        };
      };
    };

    client = { pkgs, ... }: {
      environment.systemPackages = [ pkgs.nodejs_24 pkgs.curl pkgs.iproute2 pkgs.iptables ];
    };
  };

  testScript = builtins.readFile ./vm-test.py;
}
