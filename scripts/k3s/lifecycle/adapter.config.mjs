import {
  createK8sAdapter,
  defineTarget,
  kubernetesCluster,
  gatewayApiExposure,
  envoyNativeRouting,
  portableRouting,
} from "../../dist/index.js";
const secondary = process.env.LAB_SECONDARY === "1";
const scaling = { min: 2, max: 2, targetCPU: 70 };
export default createK8sAdapter({
  pools: {
    default: {
      routes: ["appPages", secondary ? "/lab*" : "appRoutes", "pages", "pagesApi"],
      scaling,
    },
    ...(secondary ? { secondary: { routes: ["appRoutes"], scaling } } : {}),
  },
  cache:
    process.env.LAB_CACHE === "1"
      ? { enabled: true, provider: "valkey", url: "redis://lab-cache:6379" }
      : { enabled: false },
  ...(process.env.LAB_STANDBY === "1"
    ? { retention: { enabled: true, gracePeriodSeconds: 900 } }
    : {}),
  containerStrategy: "traced-assets",
  target: defineTarget({
    cluster: kubernetesCluster({
      identity: {
        kind: "kubernetes-namespace-uid",
        namespace: "kube-system",
        uid: process.env.LAB_UID,
      },
      access: { kind: "kubeconfig-context", context: process.env.LAB_CONTEXT },
    }),
    exposure: gatewayApiExposure({
      className: "adapter-lab",
      hosts: [{ hostname: "next.lab.test", tls: { enabled: true } }],
      tlsSecretName: "lab-cert",
      ingressSources: {
        cidrs: [],
        podSelectors: [
          { namespace: "adapter-eg-system", labels: { "app.kubernetes.io/name": "envoy" } },
        ],
      },
    }),
    routing:
      process.env.LAB_ROUTING === "portable"
        ? portableRouting()
        : envoyNativeRouting({
            gatewayClassName: "adapter-lab",
            controllerName: "adapter-k8s.dev/lab-gateway",
          }),
  }),
});
