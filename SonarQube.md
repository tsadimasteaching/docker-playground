# SonarQube: code quality and test coverage

How to run a SonarQube server next to Jenkins, measure the test coverage of the [backend](backend) and the [frontend](frontend), and show it, together with SonarQube's own code analysis (bugs, code smells, security hotspots, duplication), for every Jenkins build.

## Contents

1. [How it fits together](#1-how-it-fits-together)
2. [Coverage on your own machine](#2-coverage-on-your-own-machine)
3. [Start the SonarQube server](#3-start-the-sonarqube-server)
4. [Projects and token](#4-projects-and-token)
5. [Connect Jenkins](#5-connect-jenkins)
6. [Run the pipelines](#6-run-the-pipelines)
7. [Reading the results](#7-reading-the-results)
8. [Scanning without Jenkins](#8-scanning-without-jenkins)
9. [When something fails](#9-when-something-fails)
10. [Alternative: SonarQube Cloud](#10-alternative-sonarqube-cloud)
11. [Links](#11-links)

---

## 1. How it fits together

**SonarQube does not run the tests and does not measure coverage itself.** The test tools of each component record which lines the tests executed and write a report file. The *scanner* analyses the source code, adds the coverage report, and uploads everything to the SonarQube server.

```mermaid
flowchart LR
    subgraph J["Jenkins build"]
        direction TB
        T["Test stage<br/>tests + coverage"] --> R[/"coverage report"/]
        R --> S["SonarQube stage<br/>scanner"]
        S --> G{"Quality gate"}
    end

    SQ[("SonarQube server<br/>:9000")]
    S -- "upload analysis" --> SQ
    SQ -. "webhook: passed / failed" .-> G
    G -- passed --> D["Docker build + push"]
    G -. failed .-> F(["build fails"])
```

| | Backend | Frontend |
|--|---------|----------|
| Coverage tool | [JaCoCo](https://www.jacoco.org/jacoco/), `jacoco-maven-plugin` in [backend/pom.xml](backend/pom.xml) | [Vitest](https://vitest.dev/guide/coverage) with `@vitest/coverage-v8`, settings in [frontend/vite.config.js](frontend/vite.config.js) |
| Report for SonarQube | `target/site/jacoco/jacoco.xml` (XML) | `coverage/lcov.info` (LCOV) |
| Report for people | `target/site/jacoco/index.html` | `coverage/index.html` |
| Scanner | SonarQube Maven plugin: `mvn sonar:sonar` | [`sonarsource/sonar-scanner-cli`](https://hub.docker.com/r/sonarsource/sonar-scanner-cli) Docker image |
| Scanner settings | `<sonar.*>` properties in `pom.xml` | [frontend/sonar-project.properties](frontend/sonar-project.properties) |
| SonarQube project key | `tickets-backend` | `tickets-frontend` |

The two components are **two SonarQube projects**, just as they are two Jenkins jobs.

## 2. Coverage on your own machine

You do not need SonarQube to see the coverage. Each component writes a browsable HTML report:

```bash
cd backend
mvn test                       # JaCoCo runs with the tests
xdg-open target/site/jacoco/index.html
```

```bash
cd frontend
npm run coverage               # = vitest run --coverage, also prints a table in the terminal
xdg-open coverage/index.html
```

Both reports show, per file, which lines (green) and branches (yellow: only some cases taken) the tests executed, and which they did not (red). On macOS use `open` instead of `xdg-open`.

`target/` and `coverage/` are in `.gitignore`: reports are build output and are never committed.

## 3. Start the SonarQube server

SonarQube is CI infrastructure, so it gets its own compose file, [compose.sonarqube.yaml](compose.sonarqube.yaml), separate from the application's `compose.yaml`. Run it on the Jenkins VM (or any machine that Jenkins can reach and that can reach Jenkins). Jenkins itself can be installed on the VM or run as a container too ([compose.jenkins.yaml](compose.jenkins.yaml), see section 5.5).

**Requirements.** About **2 GB of free RAM** for SonarQube and its database, plus Docker. SonarQube runs Elasticsearch inside, and Elasticsearch refuses to start unless the host allows enough memory maps. Raise the limit once per host:

```bash
sudo sysctl -w vm.max_map_count=524288                                        # now
echo 'vm.max_map_count=524288' | sudo tee /etc/sysctl.d/99-sonarqube.conf     # after reboots too
```

(This is a kernel setting, so it cannot be set from inside a container. Docker Desktop on macOS/Windows usually has a high enough value already.)

**Start it:**

```bash
docker compose -f compose.sonarqube.yaml up -d
docker compose -f compose.sonarqube.yaml logs -f sonarqube     # wait for "SonarQube is operational"
```

The compose file starts two containers:

| Service | Image | Role |
|---------|-------|------|
| `sonarqube` | `sonarqube:community` | The server and web UI on port **9000**. The free *Community Build* |
| `sonar-db` | `postgres:17-alpine` | Its database. Not published to the host |

The data (projects, analyses, users, installed plugins) lives in named volumes, so it survives `down` / `up`. `down -v` wipes it.

> The SonarQube image can also run without a database container: it then uses an embedded H2 database. SonarQube supports that only for evaluation (no upgrades to newer versions), so the compose file uses PostgreSQL.

**First login.** Open `http://<vm-ip>:9000`, log in with **admin / admin**, and set a new password when asked.

## 4. Projects and token

### Create the two projects

*Projects → Create project → Local project*:

| Project display name | Project key | Main branch name |
|----------------------|-------------|------------------|
| `tickets-backend` | `tickets-backend` | `main` |
| `tickets-frontend` | `tickets-frontend` | `main` |

Keep `main` as the main branch name even while you work on another git branch. The Community Build keeps **one branch per project**: every analysis lands in it, whichever git branch Jenkins built, so the name is only a label. Which branch is built is set in the Jenkins job (section 6).

On the next page choose **Use the global setting** for the new-code definition (*previous version*). When SonarQube then asks how you want to analyse the project, you can stop: Jenkins does that.

> The keys must match the ones in the code: `<sonar.projectKey>` in [backend/pom.xml](backend/pom.xml) and `sonar.projectKey` in [frontend/sonar-project.properties](frontend/sonar-project.properties).
>
> If you skip this step, the first analysis creates the project automatically, because the token below belongs to the admin. Creating them by hand lets you choose the settings.

### Create a token for Jenkins

The scanner logs in with a token, not with a password. Click your avatar (top right) → **My Account → Security → Generate Tokens**. In recent versions *My Account* opens on *Profile*, and *Security* is in a side menu that starts collapsed: open it with the panel icon at the top left, or go straight to `http://<vm-ip>:9000/account/security`.

- **Name:** `jenkins`
- **Type:** **Global Analysis Token** (may analyse every project, can do nothing else)
- **Expires in:** e.g. 90 days, or *No expiration* on a lab server

Click **Generate** and copy the token (`sqa_...`). It is shown only **once**.

## 5. Connect Jenkins

### 5.1 Install the plugin

*Manage Jenkins → Plugins → Available plugins*: install [**SonarQube Scanner**](https://plugins.jenkins.io/sonar/). It provides the `withSonarQubeEnv` and `waitForQualityGate` steps used in the Jenkinsfiles.

### 5.2 Store the token

*Manage Jenkins → Credentials → System → Global credentials → Add Credentials*:

| Field | Value |
|-------|-------|
| Kind | **Secret text** |
| Secret | the `sqa_...` token |
| ID | `sonarqube-token` |
| Description | SonarQube analysis token |

### 5.3 Register the server

*Manage Jenkins → System → SonarQube servers*:

- Tick **Environment variables** (*Enable injection of SonarQube server configuration as build environment variables*).
- **Add SonarQube**:

| Field | Value |
|-------|-------|
| Name | `sonarqube` (the Jenkinsfiles use `withSonarQubeEnv('sonarqube')`, so the name must match) |
| Server URL | `http://<vm-ip>:9000`, e.g. `http://192.168.56.10:9000` |
| Server authentication token | `sonarqube-token` |

**Save.**

> **Do not use `http://localhost:9000`** as the server URL. The scanner runs **inside a container** (`maven` or `sonar-scanner-cli`), and there `localhost` is the container itself, not the VM. Use an address of the VM that is reachable from the containers: its IP address or DNS name. With Jenkins and SonarQube in containers on your laptop: `http://172.17.0.1:9000` (section 5.5).

### 5.4 Webhook: SonarQube → Jenkins

After the upload, SonarQube computes the result in the background. The **Quality gate** stage (`waitForQualityGate`) waits until SonarQube reports back through a webhook. Without the webhook the stage waits until its 5-minute timeout and fails.

**First allow Jenkins' address.** Recent versions of SonarQube (e.g. 26.12) refuse webhooks to local and private network addresses (`10.x`, `172.16–31.x`, `192.168.x`; protection against SSRF), unless they are listed. The Jenkins address of a lab VM or of Docker is such an address, so without this step *Create* fails with `Invalid URL: when webhook validation is enabled, webhooks cannot send requests ... to private network addresses`.

*Administration → Configuration → General Settings → Security*, section **Webhooks** → **Allowed addresses**: add the IP address of Jenkins (the `<vm-ip>` of the URL below, e.g. `192.168.56.10`, or `172.17.0.1` with the containers of section 5.5) → **Save**. Only IP addresses or CIDR ranges (`192.168.56.0/24`), no host names. Keep *Enable local webhooks validation* ticked: switching it off would allow every address.

The same from the command line, as admin:

```bash
curl -u admin:<password> -X POST "http://localhost:9000/api/settings/set?key=sonar.validateWebhooks.allowedAddresses&values=172.17.0.1"
```

Then create the webhook. In SonarQube: *Administration → Configuration → Webhooks → Create*:

| Field | Value |
|-------|-------|
| Name | `jenkins` |
| URL | `http://<vm-ip>:8080/sonarqube-webhook/` (your Jenkins URL + `/sonarqube-webhook/`, **with** the trailing slash) |
| Secret | empty (optional: the same secret can be set in Jenkins under *SonarQube servers → Advanced → Webhook Secret*) |

Here, too, `localhost` does not work: SonarQube runs in a container. If Jenkins listens on another port (see [Jenkins.md, section 1](Jenkins.md#1-installation)), use that one.

**Check it** after the first analysis (section 6): the webhook's **Last delivery** shows a date instead of *Never*, and ⋮ → *Show latest delivery* shows **Response: 200**. A green quality-gate stage alone does not prove that the webhook works: `waitForQualityGate` first asks SonarQube itself, and if the analysis is already done it never needs the webhook. With a broken webhook the builds then pass sometimes and time out at other times.

### 5.5 Jenkins in a container

If Jenkins runs from [compose.jenkins.yaml](compose.jenkins.yaml) ([Jenkins.md, Option B](Jenkins.md#option-b-jenkins-in-a-container)) next to [compose.sonarqube.yaml](compose.sonarqube.yaml), sections 5.1 to 5.4 stay the same (the SonarQube Scanner plugin is already in the image; in *Allowed addresses* of section 5.4 put the `<host>` address chosen below). Only the **two URLs** need care, because three different containers talk to each other:

```mermaid
flowchart LR
    subgraph H["Host (VM or laptop), address e.g. 192.168.56.10"]
        J["jenkins<br/>published :8080"]
        SC["maven / sonar-scanner-cli<br/>stage container"]
        SQ["sonarqube<br/>published :9000"]
    end
    J -- "starts" --> SC
    SC -- "① upload: Server URL<br/>http://192.168.56.10:9000" --> SQ
    J -- "② waitForQualityGate: Server URL<br/>http://192.168.56.10:9000" --> SQ
    SQ -- "③ webhook<br/>http://192.168.56.10:8080/sonarqube-webhook/" --> J
```

| | From | To | Setting | Value |
|--|------|----|---------|-------|
| ① | scanner, in a **stage container** started by Jenkins | SonarQube | *Manage Jenkins → System → SonarQube servers → Server URL* | `http://<host>:9000` |
| ② | Jenkins itself (`waitForQualityGate`) | SonarQube | the same Server URL | `http://<host>:9000` |
| ③ | SonarQube | Jenkins | *SonarQube → Administration → Webhooks → URL* | `http://<host>:8080/sonarqube-webhook/` |

So: **use the host's address and the published ports** in both places, exactly as in sections 5.3 and 5.4. Both containers publish their port on the host, and every container can reach the host.

What `<host>` is:

| Where it runs | `<host>` |
|---------------|----------|
| VM | the VM's IP address (`hostname -I`) or DNS name |
| Linux laptop | **`172.17.0.1`**, the host's address on Docker's default bridge (`ip -4 addr show docker0`): it does not change when you switch Wi-Fi. Your LAN IP also works, until it changes |
| Docker Desktop (macOS/Windows) | `host.docker.internal` |

**Why not the container names?** `http://sonarqube:9000` and `http://jenkins:8080` do not work, even though both are containers:

- A container resolves the names of the services of **its own** compose project only. `compose.jenkins.yaml` and `compose.sonarqube.yaml` are two projects with two networks (`jenkins_default`, `sonarqube_default`).
- Even with a shared network, ① would still fail: the scanner does not run in the Jenkins container but in a stage container that Jenkins starts on Docker's default bridge network, where no compose names exist. Jenkins hands the same Server URL to the scanner (as `SONAR_HOST_URL`) and uses it for ②, so it must work from both places.

**Check** the three connections from the containers themselves (with the host address you chose):

```bash
docker compose -f compose.jenkins.yaml exec jenkins \
    curl -s http://<host>:9000/api/system/status                                  # ②: {"status":"UP",...}
docker run --rm curlimages/curl -s http://<host>:9000/api/system/status           # ①: from a container like the scanner's
docker compose -f compose.sonarqube.yaml exec sonarqube \
    curl -s -o /dev/null -w '%{http_code}\n' http://<host>:8080/login             # ③: 200
```

If one of them hangs, a firewall on the host blocks container traffic to the published port (e.g. `ufw`): allow 8080 and 9000, or allow traffic from the Docker networks (`172.16.0.0/12`).

Set *Manage Jenkins → System → Jenkins Location → Jenkins URL* to `http://<host>:8080/` as well, so the links in Jenkins (and from the SonarQube badge) point to the right place.

> Both on one laptop need about **4 GB** of RAM for Docker (Jenkins ~1 GB, SonarQube + PostgreSQL ~2 GB, plus the build containers). On Docker Desktop raise the limit under *Settings → Resources*.

## 6. Run the pipelines

Both [backend/Jenkinsfile](backend/Jenkinsfile) and [frontend/Jenkinsfile](frontend/Jenkinsfile) have a parameter **`SONAR_ANALYSIS`**, **unticked by default**, so the pipelines also work on a Jenkins without SonarQube. Run the job with **Build with Parameters** and tick `SONAR_ANALYSIS`.

If there is no `SONAR_ANALYSIS` in the form (only `PUSH_IMAGE`), Jenkins has not yet run a Jenkinsfile that has it:

- The job must build a branch whose Jenkinsfile has the SonarQube stages: check *Configure → Branch Specifier* (e.g. `*/main`), and that the change is pushed. The **SonarQube** stage must appear in the build; the first lines of the log show which branch and commit were checked out.
- Jenkins learns the parameters by running the Jenkinsfile, so run **Build Now** once more after changing the branch; the next build has the new parameter.

> To always analyse, change `defaultValue: false` to `true` for `SONAR_ANALYSIS` in the Jenkinsfile.

**Backend:**

```mermaid
flowchart TB
    subgraph BT["maven container"]
        direction TB
        S1["Build"] --> S2["Test<br/>+ JaCoCo"] --> S3["SonarQube<br/>mvn sonar:sonar"] --> S4["Package"]
    end
    S4 --> QG{"Quality gate"} -- passed --> DB["Docker build"] --> DP["Docker push"]
    S2 -.-> R[/"jacoco.xml"/]
    R -.-> S3
```

| Stage | Command | Notes |
|-------|---------|-------|
| Test | `mvn test` | JaCoCo's `prepare-agent` attaches to the test JVM; its `report` goal (bound to the `test` phase) writes `target/site/jacoco/jacoco.xml` |
| SonarQube | `mvn sonar:sonar` inside `withSonarQubeEnv('sonarqube')` | Analyses `src/`, reads the compiled classes and the JaCoCo report left by the earlier stages, uploads |
| Quality gate | `waitForQualityGate abortPipeline: true` | Fails the build if the gate fails, so no image is built |

**Frontend:**

```mermaid
flowchart TB
    subgraph BT["node container"]
        direction TB
        S1["Install"] --> S2["Test<br/>+ coverage"] --> S3["Build"]
    end
    S3 --> SC["SonarQube<br/>sonar-scanner-cli container"] --> QG{"Quality gate"} -- passed --> DB["Docker build"] --> DP["Docker push"]
    S2 -.-> R[/"lcov.info"/]
    R -.-> SC
```

| Stage | Command | Notes |
|-------|---------|-------|
| Test | `vitest run --coverage ...` | Writes `coverage/lcov.info` |
| SonarQube | `sonar-scanner` in the `sonarsource/sonar-scanner-cli` container, inside `withSonarQubeEnv('sonarqube')` | Reads [sonar-project.properties](frontend/sonar-project.properties). `args '--entrypoint='` lets Jenkins start the container its own way; `SONAR_USER_HOME` keeps the scanner's cache in the workspace (`.sonar`) because the container runs as the Jenkins user |
| Quality gate | `waitForQualityGate abortPipeline: true` | As for the backend |

The first analysis is slow: the scanner downloads the analysers (and, for the Maven plugin, a Java runtime) from the server. Later builds use the cache.

## 7. Reading the results

On the build page in Jenkins there is a **SonarQube** badge with the quality-gate status and a link to the project in SonarQube.

In SonarQube, each project's **Overview** has two tabs:

- **New Code**: only the code changed since the previous version. The **quality gate** is evaluated on this tab.
- **Overall Code**: the whole code base.

| Metric | Meaning |
|--------|---------|
| **Coverage** | Combines line and branch coverage: the share of lines and of branch outcomes (both sides of each `if`, every `case`) the tests executed |
| **Reliability** (bugs) | Code that is probably wrong |
| **Security** (vulnerabilities) / **Security Hotspots** | Code to fix / code a person must review |
| **Maintainability** (code smells) | Code that works but is hard to read or change |
| **Duplications** | Share of duplicated lines |

Click on the coverage figure to get a list of files and, for each file, the source with a coloured bar per line: green covered, red not covered, yellow partly covered branches.

**Quality gate.** The default gate **Sonar way** fails if the **new** code has coverage below **80%**, more than 3% duplication, or any new issue or unreviewed hotspot. The first analysis of a project has no "new" code, so it passes; the gate starts to matter from the second analysis on. *Quality Gates* (top menu) shows the conditions; the Community Build lets you copy the gate and edit the copy, e.g. to lower the coverage threshold for a course.

**Exclude files from coverage.** Code that is not worth testing (e.g. `main.js` that only mounts the app, configuration classes) can be excluded from the coverage figure without excluding it from the rest of the analysis:

```properties
# frontend/sonar-project.properties
sonar.coverage.exclusions=src/main.js
```

```xml
<!-- backend/pom.xml, <properties> -->
<sonar.coverage.exclusions>**/TicketsApplication.java,**/config/**</sonar.coverage.exclusions>
```

> The Community Build analyses **one branch per project** (the main branch) and does not decorate pull requests. Branch and PR analysis need a paid edition or SonarQube Cloud (section 10).

## 8. Scanning without Jenkins

Useful to try out the server or a change to the settings. Use a token with access to the project (e.g. the one from section 4) and the URL of the server.

**Backend** (Maven on your machine):

```bash
cd backend
mvn test sonar:sonar -Dsonar.host.url=http://localhost:9000 -Dsonar.token=sqa_...
```

**Frontend** (scanner in Docker; `--network host` so that `localhost` inside the container is your machine, Linux only):

```bash
cd frontend
npm run coverage
docker run --rm --network host \
    -e SONAR_HOST_URL=http://localhost:9000 \
    -e SONAR_TOKEN=sqa_... \
    -v "$PWD:/usr/src" \
    sonarsource/sonar-scanner-cli:12
```

On macOS/Windows drop `--network host` and use `http://host.docker.internal:9000`.

Do not put the token in a file of the repository: pass it on the command line or as the `SONAR_TOKEN` environment variable.

## 9. When something fails

| Error | Cause and fix |
|-------|---------------|
| SonarQube container exits; log: `max virtual memory areas vm.max_map_count [65530] is too low` | Set `vm.max_map_count` on the host (section 3) |
| SonarQube container exits with code 137, or the host freezes | Not enough memory. Give the VM at least 4 GB in total (Jenkins + SonarQube) |
| `No such DSL method 'withSonarQubeEnv'` / `'waitForQualityGate'` | The **SonarQube Scanner** plugin is not installed (section 5.1) |
| `SonarQube installation defined in this job (sonarqube) does not match any configured installation` | No server named exactly `sonarqube` in *Manage Jenkins → System* (section 5.3) |
| `Connection refused` / `Failed to query server version` / `Fail to get bootstrap index from server` in the SonarQube stage | The server URL in Jenkins is `localhost` (wrong inside a container) or the server is not up. Use the VM's IP (section 5.3) and check `http://<vm-ip>:9000` in a browser |
| Same errors with Jenkins in a container, and the Server URL is `http://sonarqube:9000` | Container names do not resolve across the two compose projects nor in the scanner's stage container: use the host's address (section 5.5) |
| Jenkins in a container: `permission denied while trying to connect to the Docker daemon socket` | `DOCKER_GID` in `.env` is not the group of the socket: find it again ([Jenkins.md, Option B](Jenkins.md#option-b-jenkins-in-a-container)) and `docker compose -f compose.jenkins.yaml up -d` |
| Jenkins in a container: the SonarQube or Test stage does not find files (`jacoco.xml`, `sonar-project.properties`, `package.json`) | The stage container does not see the workspace. The build log must say `Jenkins seems to be running inside container`, and `docker run` must have `--volumes-from`. Run Jenkins from `compose.jenkins.yaml`, not with a bind mount of another host path |
| `Not authorized` / `HTTP 401` | Token missing, wrong or expired: generate a new one and update the `sonarqube-token` credential |
| `You're not authorized to analyze this project` / `HTTP 403` | The token's user may not create or analyse the project. Create the projects by hand (section 4) or use a Global Analysis Token of an admin |
| Creating the webhook: `Invalid URL: when webhook validation is enabled, webhooks cannot send requests ... to private network addresses` | Add the IP address of Jenkins to *Allowed addresses* (section 5.4) |
| Quality gate stage: `Timeout has been exceeded` (stays at `PENDING`) | The webhook is missing or SonarQube cannot reach Jenkins: check the URL in section 5.4, and *Administration → Webhooks → (last delivery)* in SonarQube for the error |
| Quality gate stage: `Pipeline aborted due to quality gate failure: ERROR` | Works as intended: open the link to SonarQube to see which condition failed (section 7) |
| Coverage is **0%** although tests exist | The report was not written or not found. Backend: is `target/site/jacoco/jacoco.xml` there after `mvn test`? Frontend: did the Test stage run with `--coverage`, and does `coverage/lcov.info` exist? The scanner log prints which report files it reads |
| Frontend: coverage shown on the tests instead of the code, or `can't be indexed twice` | A file is both a source and a test: `sonar.exclusions` and `sonar.test.inclusions` in [sonar-project.properties](frontend/sonar-project.properties) must list the same test files |
| Frontend: `AccessDeniedException` / `permission denied` under `/opt/sonar-scanner/.sonar` | The `SONAR_USER_HOME` line in the `environment` block of the Jenkinsfile is missing |
| Backend: `Unsupported class file major version` in the JaCoCo or Sonar output | The JaCoCo version does not know the Java version. Use a JaCoCo release that supports it (`jacoco.version` in `pom.xml`) |

## 10. Alternative: SonarQube Cloud

[SonarQube Cloud](https://sonarcloud.io) (formerly SonarCloud) is SonarQube as a service, **free for public repositories**. No server to run, no `vm.max_map_count`, no webhook, and it analyses branches and pull requests.

The coverage part stays the same (JaCoCo, Vitest, the same report files). The differences:

1. Log in with GitHub, import the organization and the repository, and create two projects (*monorepo* setup), one per component. Note the **organization key** and the **project keys** it shows.
2. Set `sonar.organization` and these project keys: in the `pom.xml` properties and in `sonar-project.properties`.
3. In Jenkins, register a server with URL `https://sonarcloud.io` and a token from SonarQube Cloud (*My Account → Security*). The webhook to Jenkins is still needed for `waitForQualityGate`, so Jenkins must be reachable from the internet. Without that, drop the Quality gate stage and check the result on sonarcloud.io.

With GitHub Actions instead of Jenkins, SonarQube Cloud provides a ready-made action ([SonarSource/sonarqube-scan-action](https://github.com/SonarSource/sonarqube-scan-action)).

## 11. Links

- SonarQube Community Build documentation: <https://docs.sonarsource.com/sonarqube-community-build/>
- Docker installation and host requirements: <https://docs.sonarsource.com/sonarqube-community-build/setup-and-upgrade/install-the-server/installing-sonarqube-from-docker/>
- Jenkins integration: <https://docs.sonarsource.com/sonarqube-community-build/devops-platform-integration/jenkins/>
- Test coverage parameters (all languages): <https://docs.sonarsource.com/sonarqube-community-build/analyzing-source-code/test-coverage/test-coverage-parameters/>
- JaCoCo Maven plugin: <https://www.jacoco.org/jacoco/trunk/doc/maven.html>
- Vitest coverage: <https://vitest.dev/guide/coverage>
