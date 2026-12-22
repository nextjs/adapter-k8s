import { createHash } from "node:crypto";
import {
  assertSafeGcpResourceName,
  assertSafeReleaseName,
  assertSafeProjectId,
  assertSafeBuildId,
  renderImagePullSecrets,
  routingServiceResourceNames,
} from "./utils.js";

// Single source of truth for the traffic-ext registration Job name. deploy.ts's
// "delete old jobs" cleanup MUST match this exactly — a mismatch deletes the current job
// mid-run, so the extension never gets registered. Kubernetes Jobs are immutable, so each
// build needs a distinct name. A 12-hex-character SHA-256 suffix preserves 48 bits of the
// complete build ID while always fitting after the 40-character release-name limit.
export const ROUTE_EXT_JOB_IMAGE =
  "gcr.io/google.com/cloudsdktool/google-cloud-cli@sha256:6fd292185f0efc136eff2f6d20287870e5b66619818d5108c31ad55311722028";

export function routeExtJobName(releaseName: string, buildId: string): string {
  const buildDigest = createHash("sha256").update(buildId).digest("hex").slice(0, 12);
  return `${releaseName}-route-ext-${buildDigest}`;
}

export function renderRouteExtUpdateJob({
  releaseName,
  projectId,
  buildId,
  extensionName = `${releaseName}-traffic-ext`,
  addressName = `${releaseName}-ip`,
  documentDigest,
  pullSecrets,
}: {
  releaseName: string;
  projectId: string;
  buildId: string;
  extensionName?: string;
  addressName?: string;
  /**
   * S9. SHA-256 of the route-extension.yaml body this chart rendered
   * (routeExtDocumentDigest()). The Job refuses to import a mounted document that does not
   * hash to this. Optional so a direct caller without the ConfigMap in hand still renders a
   * working Job — the field checks below remain as a floor.
   */
  documentDigest?: string;
  /**
   * `imagePullSecrets` names (config `imagePullSecrets`), stamped on this Job's pod spec
   * like every other pod the chart creates. The cloud-sdk image itself is public gcr.io,
   * but clusters that mirror it behind a private registry (or admission policies that
   * require the field) need the reference here too — and one pod-creating template
   * silently exempt from the config surface is exactly how gaps like this start.
   */
  pullSecrets?: string[];
}): string {
  // These are spliced unescaped into a `/bin/sh -c` script that runs under a
  // privileged Workload-Identity service account. Validate against a safe charset
  // before interpolation so shell metacharacters can't break out of the script.
  assertSafeReleaseName(releaseName);
  assertSafeProjectId(projectId);
  assertSafeBuildId(buildId);
  assertSafeGcpResourceName(extensionName, "traffic extension name");
  assertSafeGcpResourceName(addressName, "global address name");
  if (documentDigest !== undefined && !/^[a-f0-9]{64}$/.test(documentDigest)) {
    throw new Error(
      `Invalid route-extension documentDigest ${JSON.stringify(documentDigest)}: expected a 64-character lowercase hex SHA-256 digest.`,
    );
  }
  const routingServiceName = routingServiceResourceNames(releaseName).service;
  // Registry pull auth — "" when unconfigured, keeping existing charts byte-identical.
  const pullSecretsBlock = renderImagePullSecrets(pullSecrets, "      ");
  // Include buildId in the Job name so each deploy creates a fresh Job
  // (K8s Jobs are immutable — can't update an existing one)
  return `apiVersion: batch/v1
kind: Job
metadata:
  name: ${routeExtJobName(releaseName, buildId)}
  labels:
    app.kubernetes.io/name: "${releaseName}"
    app.kubernetes.io/component: route-ext-job
  annotations:
    # The Job name carries only a digest of the build id — record the full id for
    # operators (an annotation, not a label: build ids may exceed the 63-char label cap).
    adapter-k8s.dev/build-id: "${buildId}"
spec:
  # Sweep finished Jobs so re-registrations don't accumulate in the namespace.
  # Under cutover.mode: job (GitOps), omit TTL by default (or set routeExt.ttlSecondsAfterFinished: null)
  # so the reconciler does not re-create and re-run a TTL-swept Job every hour; cutover GC sweeps old Jobs.
  {{- if and .Values.routeExt (kindIs "map" .Values.routeExt) (hasKey .Values.routeExt "ttlSecondsAfterFinished") }}
  {{- $ttl := .Values.routeExt.ttlSecondsAfterFinished }}
  {{- if not (kindIs "invalid" $ttl) }}
  {{- if not (and (or (kindIs "int" $ttl) (kindIs "int64" $ttl) (kindIs "float64" $ttl)) (eq (float64 (int64 $ttl)) (float64 $ttl)) (ge (int64 $ttl) 0)) }}
  {{- fail (printf "routeExt.ttlSecondsAfterFinished must be a non-negative integer or null, got %v" $ttl) }}
  {{- end }}
  ttlSecondsAfterFinished: {{ int64 $ttl }}
  {{- end }}
  {{- else if not (and .Values.cutover (eq .Values.cutover.mode "job")) }}
  ttlSecondsAfterFinished: 3600
  {{- end }}
  # Bound total Job wall-clock time across all backoffLimit+1 attempts so a wedged gcloud
  # call cannot linger indefinitely while leaving ample budget for multi-zone NEG discovery.
  activeDeadlineSeconds: 2400
  template:
    metadata:
      labels:
        app.kubernetes.io/name: "${releaseName}"
        app.kubernetes.io/component: route-ext-job
    spec:
      serviceAccountName: ${releaseName}-deploy-sa
${pullSecretsBlock}      # This Job uses the same immutable multi-platform image index on amd64 and arm64. Keep
      # it on the release's target architecture so registration follows the same scheduling
      # contract as the adapter-built workloads.
      nodeSelector:
        kubernetes.io/arch: "{{ .Values.global.targetArchitecture }}"
      # NOTE: the SA token stays automounted — this Job needs Workload Identity to call
      # gcloud. It still runs as an unprivileged user with a locked-down container.
      securityContext:
        runAsNonRoot: true
        runAsUser: 65534
        runAsGroup: 65534
        fsGroup: 65534
        seccompProfile:
          type: RuntimeDefault
      containers:
        - name: update-ext
          # Pinned by digest: this Job runs under the privileged deploy Workload
          # Identity, so a retagged/compromised mutable tag would execute under
          # those permissions. The pinned OCI index contains linux/amd64 and linux/arm64
          # children (verified with docker manifest inspect -v on 2026-08-06); kubelet selects
          # the child matching the nodeSelector above. Re-resolve the INDEX digest when updating.
          image: ${ROUTE_EXT_JOB_IMAGE}
          securityContext:
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            capabilities:
              drop: ["ALL"]
          command: ["/bin/sh", "-c"]
          args:
            - |
              set -e
              NEG="${releaseName}-routing-neg"
              BS="${routingServiceName}"
              # Reconcile existing installations too: init skips already-created resources.
              # Keep the legacy TCP check until destroy; never delete an attached check.
              HC="${releaseName}-routing-ready-hc"
              if ! HC_STATE=$(gcloud compute health-checks describe "$HC" --global --project=${projectId} \
                --format='csv[no-heading](type,httpHealthCheck.port,httpHealthCheck.requestPath,checkIntervalSec,timeoutSec,healthyThreshold,unhealthyThreshold)'); then
                gcloud compute health-checks create http "$HC" --global --project=${projectId} \
                  --port=8081 --request-path=/readyz --check-interval=5s --timeout=5s \
                  --healthy-threshold=2 --unhealthy-threshold=2 --quiet
                HC_STATE="HTTP,8081,/readyz,5,5,2,2"
              fi
              if [ "$HC_STATE" != "HTTP,8081,/readyz,5,5,2,2" ]; then
                gcloud compute health-checks update http "$HC" --global --project=${projectId} \
                  --port=8081 --request-path=/readyz --check-interval=5s --timeout=5s \
                  --healthy-threshold=2 --unhealthy-threshold=2 --quiet
              fi
              BS_STATE=$(gcloud compute backend-services describe "$BS" --global --project=${projectId} \
                --format='csv[no-heading](healthChecks[0].basename(),connectionDraining.drainingTimeoutSec)')
              if [ "$BS_STATE" != "$HC,60" ]; then
                gcloud compute backend-services update "$BS" --global --project=${projectId} \
                  --health-checks="$HC" --connection-draining-timeout=60 --quiet
              fi
              # 1. Discover ALL forwarding rules for this gateway (HTTP *and* HTTPS). Attaching
              #    only HTTPS leaves http:// traffic bypassing ext_proc, so middleware auth /
              #    rewrites can be bypassed over http://. Wait for the GKE Gateway controller to
              #    provision them; fail loudly if absent (never silently "succeed" unregistered).
              # Discover forwarding rules by the gateway's OWN frontend IP, never by a
              # name~releaseName substring: a short or shared release name (e.g. "app") would
              # regex-match another application's forwarding rules and attach this middleware
              # to their load balancer. The reserved static IP "${addressName}" is this
              # gateway's frontend, so filtering on IPAddress selects exactly this LB's rules.
              echo "Resolving gateway frontend IP (${addressName})..."
              GWIP=$(gcloud compute addresses describe ${addressName} --global \
                --project=${projectId} --format="value(address)" 2>/dev/null)
              if [ -z "$GWIP" ]; then
                echo "ERROR: could not resolve gateway IP '${addressName}'. Refusing to fall"
                echo "back to name matching (could attach middleware to another app's LB)."
                exit 1
              fi
              echo "Gateway IP: $GWIP — discovering only forwarding rules on this IP..."
              FRS=""
              for i in $(seq 1 40); do
                FRS=$(gcloud compute forwarding-rules list --project=${projectId} \
                  --filter="IPAddress=$GWIP" --format="value(selfLink)" 2>/dev/null)
                [ -n "$FRS" ] && break
                sleep 5
              done
              if [ -z "$FRS" ]; then
                echo "ERROR: no forwarding rules on IP $GWIP after waiting (gateway not provisioned?)."
                exit 1
              fi
              echo "Forwarding rules:"; echo "$FRS"
              # 2. Attach the standalone routing-service NEG to the ext_proc backend service.
              #    The GKE NEG controller creates the NEG asynchronously after the Service is
              #    applied, so wait for it; fail loudly if it never appears.
              echo "Waiting for NEG $NEG..."
              ZONES=""
              for i in $(seq 1 40); do
                ZONES=$(gcloud compute network-endpoint-groups list --project=${projectId} \
                  --filter="name=$NEG" --format="value(zone.basename())" 2>/dev/null | sort -u)
                [ -n "$ZONES" ] && break
                sleep 5
              done
              if [ -z "$ZONES" ]; then
                echo "ERROR: NEG $NEG not found after waiting."
                exit 1
              fi
              # Attach each zonal NEG SYNCHRONOUSLY. add-backend has no --async flag (passing it
              # errors "unrecognized arguments: --async" and the attach never happens — which only
              # bites on a FRESH backend, since existing attachments survive redeploys), and
              # concurrent attaches to one backend conflict on its resource version, so this is
              # sequential (a few zones take a couple of minutes). The confirm loop below is the
              # source of truth, so a transient/duplicate error here doesn't fail the job outright.
              ZC=0
              for Z in $ZONES; do
                echo "Attaching NEG $NEG ($Z) to backend $BS..."
                if ! gcloud compute backend-services add-backend $BS --global --project=${projectId} \
                  --network-endpoint-group=$NEG --network-endpoint-group-zone=$Z \
                  --balancing-mode=RATE --max-rate-per-endpoint=1000 --quiet; then
                  echo "Attach request for $NEG ($Z) failed; verifying final backend state..."
                fi
                ZC=$((ZC + 1))
              done
              echo "Confirming $ZC zonal NEG(s) attached..."
              for i in $(seq 1 40); do
                ATTACHED=$(gcloud compute backend-services describe $BS --global --project=${projectId} \
                  --format="value(backends[].group)" 2>/dev/null | tr ';,' '\\n\\n' | grep -c "$NEG" || true)
                [ "$ATTACHED" -ge "$ZC" ] && break
                sleep 3
              done
              if [ "\${ATTACHED:-0}" -lt "$ZC" ]; then
                echo "ERROR: only \${ATTACHED:-0}/$ZC zonal NEG(s) attached to $BS after waiting."
                exit 1
              fi
              # 3. Register the ext_proc TRAFFIC extension attached to EVERY forwarding rule
              #    (route extensions are unsupported on the global external ALB; traffic
              #    extensions run post-cache on origin traffic). Expand the placeholder line
              #    into one entry per forwarding rule.
              # A projected ConfigMap can change between reads. Verify one private snapshot,
              # then expand and import only those bytes, never reopen the mutable mount.
              umask 077
              WORK_DIR=$(mktemp -d /tmp/route-ext.XXXXXX)
              trap 'rm -rf "$WORK_DIR"' EXIT
              cp /config/route-extension.yaml "$WORK_DIR/route-extension.yaml"
              # N73 (SECURITY). /config is an operator-mutable ConfigMap, and this Job
              # imports whatever it finds there under a Workload Identity holding
              # networkservices.lbTrafficExtensions.* + compute.backendServices.update.
              # A rewritten \`service\`/\`authority\` would point this LB's callout at a
              # DIFFERENT backend — i.e. insert a middleware tier that sees and rewrites
              # every request. Both values are fully determined by the release name,
              # project, and the Helm release namespace, so verify them against the
              # values this Job was RENDERED with instead of trusting the mount. (The
              # residual IAM exposure — the binding is project-wide, so any principal who
              # can create a pod in this release namespace can set
              # serviceAccountName: ${releaseName}-deploy-sa and inherit it — needs a
              # resource condition on the binding in cli/init.ts; that is tracked
              # separately.)
              # S9 (SECURITY). WHOLE-DOCUMENT verification. The field checks below were the
              # only ones, and they left forwardingRules, celExpression, timeout, failOpen,
              # supportedEvents and loadBalancingScheme unverified — so a
              # ConfigMap carrying a VICTIM load balancer's forwarding rules plus the three
              # expected strings passed, and this Job attached the app's own verified
              # extension to someone else's LB (their traffic through this routing service,
              # its verdicts onto their requests). Pin the mount to the exact bytes the chart
              # rendered instead: everything is then covered, including fields added later.
              #
              # Hashed BEFORE the placeholder expansion, because the forwarding rules are
              # discovered from gcloud in this Job, not read from the mount — which is only
              # true while the placeholder is the sole source of them, so require it.
              EXPECT_DIGEST="${documentDigest ?? ""}"
              if [ -n "$EXPECT_DIGEST" ]; then
                if ! grep -q 'FORWARDING_RULE_PLACEHOLDER' "$WORK_DIR/route-extension.yaml"; then
                  echo "ERROR: route-extension.yaml carries no FORWARDING_RULE_PLACEHOLDER."
                  echo "Refusing to import: forwarding rules must come from this Job's own"
                  echo "discovery, never from the mounted ConfigMap."
                  exit 1
                fi
                GOT_DIGEST=$(sha256sum "$WORK_DIR/route-extension.yaml" | cut -d" " -f1)
                if [ "$GOT_DIGEST" != "$EXPECT_DIGEST" ]; then
                  echo "ERROR: route-extension.yaml does not match the rendered chart."
                  echo "  expected sha256: $EXPECT_DIGEST"
                  echo "  found sha256:    $GOT_DIGEST"
                  echo "Refusing to import: the mounted ConfigMap was modified after render."
                  exit 1
                fi
                echo "route-extension.yaml matches the rendered chart (sha256) ✓"
              fi
              echo "$FRS" | sed 's/^/  - "/; s/$/"/' > "$WORK_DIR/fr_list.yaml"
              awk -v forwarding_rules="$WORK_DIR/fr_list.yaml" \
                '/FORWARDING_RULE_PLACEHOLDER/{while((getline l < forwarding_rules)>0) print l; next} {print}' \
                "$WORK_DIR/route-extension.yaml" > "$WORK_DIR/ext.yaml"
              EXPECT_SERVICE="projects/${projectId}/global/backendServices/${routingServiceName}"
              EXPECT_AUTHORITY="${routingServiceName}.{{ .Release.Namespace }}.svc.cluster.local"
              GOT_SERVICE=$(sed -n 's/^ *service: *"\\(.*\\)" *$/\\1/p' "$WORK_DIR/ext.yaml")
              GOT_AUTHORITY=$(sed -n 's/^ *authority: *"\\(.*\\)" *$/\\1/p' "$WORK_DIR/ext.yaml")
              if [ "$GOT_SERVICE" != "$EXPECT_SERVICE" ]; then
                echo "ERROR: route-extension.yaml service mismatch."
                echo "  expected: $EXPECT_SERVICE"
                echo "  found:    $GOT_SERVICE"
                echo "Refusing to import: the mounted ConfigMap would attach this app's"
                echo "ext_proc callout to a backend service it does not own."
                exit 1
              fi
              if [ "$GOT_AUTHORITY" != "$EXPECT_AUTHORITY" ]; then
                echo "ERROR: route-extension.yaml authority mismatch."
                echo "  expected: $EXPECT_AUTHORITY"
                echo "  found:    $GOT_AUTHORITY"
                exit 1
              fi
              # The extension name is authenticated by the composition operation; a mismatch
              # means the mount was replaced wholesale.
              if ! grep -q '^name: "${extensionName}"$' "$WORK_DIR/ext.yaml"; then
                echo "ERROR: route-extension.yaml is not for ${extensionName}."
                exit 1
              fi
              echo "route-extension.yaml verified against rendered service/authority ✓"
              gcloud service-extensions lb-traffic-extensions import \
                ${extensionName} \
                --project=${projectId} \
                --location=global \
                --source="$WORK_DIR/ext.yaml" \
                --quiet
          env:
            - name: CLOUDSDK_CORE_PROJECT
              value: "${projectId}"
            # gcloud refuses to run when its config home is unwritable; running as
            # non-root with a read-only root FS, point it at the /tmp emptyDir.
            - name: CLOUDSDK_CONFIG
              value: /tmp/.config/gcloud
          volumeMounts:
            - name: config
              mountPath: /config
              readOnly: true
            - name: tmp
              mountPath: /tmp
          resources:
            requests:
              cpu: 100m
              memory: 256Mi
              ephemeral-storage: 128Mi
            limits:
              cpu: 500m
              memory: 512Mi
              ephemeral-storage: 256Mi
      volumes:
        - name: config
          configMap:
            name: ${releaseName}-route-ext-config
        - name: tmp
          emptyDir:
            sizeLimit: 128Mi
      restartPolicy: Never
  backoffLimit: 3
`;
}
