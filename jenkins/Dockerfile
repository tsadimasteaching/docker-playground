# Jenkins controller image for the pipelines of this repo. Used by ../compose.jenkins.yaml.
#
# The official image has no Docker CLI, but the Jenkinsfiles run their stages in
# containers (agent { docker { ... } }) and build images (docker build / push).
# This image adds the CLI; the daemon is the host's, reached through the
# /var/run/docker.sock mounted by the compose file ("Docker outside of Docker").
FROM jenkins/jenkins:lts-jdk21

USER root

# Docker CLI + buildx (docker build uses BuildKit through buildx) from Docker's apt repository.
# Only the client: no daemon runs in this container.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl \
 && install -m 0755 -d /etc/apt/keyrings \
 && curl -fsSL https://download.docker.com/linux/debian/gpg \
      -o /etc/apt/keyrings/docker.asc \
 && echo "deb [signed-by=/etc/apt/keyrings/docker.asc]" \
      "https://download.docker.com/linux/debian" \
      "$(. /etc/os-release && echo "$VERSION_CODENAME") stable" \
      > /etc/apt/sources.list.d/docker.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends \
      docker-ce-cli docker-buildx-plugin \
 && rm -rf /var/lib/apt/lists/*

USER jenkins

# Plugins the Jenkinsfiles need, installed at build time (see plugins.txt).
COPY --chown=jenkins:jenkins plugins.txt /usr/share/jenkins/ref/plugins.txt
RUN jenkins-plugin-cli --plugin-file /usr/share/jenkins/ref/plugins.txt
