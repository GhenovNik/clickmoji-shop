# Google Cloud access for Clickmoji

## Enable in this order

1. **Check billing first.** The curator must verify in the Google Cloud Billing console that the
   billing account is still a Free Trial account and has never been upgraded to paid. If it was
   upgraded or its status cannot be confirmed, stop. The $300 Welcome credit cannot pay for
   Vertex AI when the trial started or the account was upgraded on or after November 16, 2026.
   Check the trial start date before relying on that credit.
   [Google Cloud Free Program](https://docs.cloud.google.com/free/docs/free-cloud-features)
2. Set up the Google Cloud identities and permissions below. Keep `GOOGLE_AI_ACCESS` unchanged
   on Vercel while preparing the project.
3. Run the free `countTokens` check below for the models in use. It checks model resolution for
   the local identity in the chosen project. Generation access can differ.
4. Set the Production variables and deploy. Verify the first generation as described below.

## Google Cloud setup

Choose a dedicated production service account. Replace all placeholders before running the
commands. Use the team issuer in the Vercel project's OIDC settings. The OIDC policy checks
the exact subject (team slug, project name, and production environment) and the immutable
Vercel project ID. Vercel's default audience is the team URL.
[Vercel GCP setup](https://vercel.com/docs/oidc/gcp) · [Vercel OIDC claims](https://vercel.com/docs/oidc/reference)

```bash
PROJECT_ID='<gcp-project-id>'
TEAM='<vercel-team-slug>'
NAME='<vercel-project-name>'
VERCEL_PROJECT_ID='<immutable-vercel-project-id>'
POOL='clickmoji-vercel'
PROVIDER='production'
SA_ID='clickmoji-vertex'
ROLE='clickmojiVertexPredict'
SA_EMAIL="${SA_ID}@${PROJECT_ID}.iam.gserviceaccount.com"
SUBJECT="owner:${TEAM}:project:${NAME}:environment:production"

PROJECT_NUMBER="$(gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)')"

gcloud services enable aiplatform.googleapis.com iam.googleapis.com \
  iamcredentials.googleapis.com sts.googleapis.com --project="$PROJECT_ID"

gcloud iam workload-identity-pools create "$POOL" \
  --project="$PROJECT_ID" --location=global --display-name='Clickmoji Vercel'

gcloud iam workload-identity-pools providers create-oidc "$PROVIDER" \
  --project="$PROJECT_ID" --location=global --workload-identity-pool="$POOL" \
  --issuer-uri="https://oidc.vercel.com/${TEAM}" \
  --allowed-audiences="https://vercel.com/${TEAM}" \
  --attribute-mapping='google.subject=assertion.sub' \
  --attribute-condition="assertion.sub == '${SUBJECT}' && assertion.project_id == '${VERCEL_PROJECT_ID}' && assertion.environment == 'production'"

gcloud iam service-accounts create "$SA_ID" \
  --project="$PROJECT_ID" --display-name='Clickmoji Vertex caller'

gcloud iam roles create "$ROLE" --project="$PROJECT_ID" \
  --title='Clickmoji Vertex prediction' \
  --permissions='aiplatform.endpoints.predict' --stage=GA

gcloud projects add-iam-policy-binding "$PROJECT_ID" \
  --member="serviceAccount:${SA_EMAIL}" --role="projects/${PROJECT_ID}/roles/${ROLE}"

gcloud iam service-accounts add-iam-policy-binding "$SA_EMAIL" \
  --project="$PROJECT_ID" --role='roles/iam.workloadIdentityUser' \
  --member="principal://iam.googleapis.com/projects/${PROJECT_NUMBER}/locations/global/workloadIdentityPools/${POOL}/subject/${SUBJECT}"
```

## Models and the free check

The app and catalogue scripts use the Vertex endpoint at `global`. The image models use that
location, and the rates in [ai-pricing.ts](../src/lib/ai-pricing.ts) match the global, on-demand
prices below. Prices are USD per million tokens. Google charges for requests returning HTTP 200.
Clickmoji preserves its existing treatment of ambiguous text failures and missing usage reports.
For a Vertex HTTP 200 response with a known prompt block, no candidates, and no usage report,
Clickmoji records the input portion of that call's reservation as an upper estimate. Other Vertex
image replies without token counts keep the full reservation.
[Model Garden pricing](https://cloud.google.com/model-garden/pricing)

| Configured model                                                                                                       | `countTokens` at `global`, 2026-12-29 | Input | Text output | Image output |
| ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------: | ----: | ----------: | -----------: |
| [gemini-nano-banana-2.1](https://docs.cloud.google.com/gemini/platform/models/gemini/nano-banana-2-1.md.txt)           |                                   200 |  1.50 |        7.50 |           30 |
| [gemini-3.1-flash-lite-image](https://docs.cloud.google.com/gemini/platform/models/gemini/3-1-flash-lite-image.md.txt) |                                   200 |  0.25 |        1.50 |           30 |
| [gemini-nano-banana-3](https://docs.cloud.google.com/gemini/platform/models/gemini/nano-banana-3.md.txt)               |                                   200 |  1.50 |        7.50 |           30 |
| [gemini-helium](https://docs.cloud.google.com/gemini/platform/models/gemini/helium.md.txt)                             |                                   200 |  1.50 |        7.50 |            — |
| [gemini-3.5-flash-lite](https://docs.cloud.google.com/gemini/platform/models/gemini/3-5-flash-lite.md.txt)             |                                   200 |  0.30 |        2.50 |            — |
| [gemini-2.5-flash](https://docs.cloud.google.com/gemini/platform/models/gemini/2-5-flash.md.txt)                       |               404, retired 2026-10-20 |     — |           — |            — |
| gemini-3.1-flash-image                                                                                                 |                           Not checked |  0.50 |           3 |           60 |

Helium generation is limited to verified enterprise customers in select regions. The recorded
`countTokens` result did not test `generateContent`. A deployment configured to use the retired
`gemini-2.5-flash` receives the Vertex error for that model. The access setting keeps the configured
models and the existing retry policy.

Keep Vertex disabled for configurations using `gemini-3.1-flash-image` until its exact model ID
has passed the free `countTokens` check.

Run the check on a Mac with an existing ADC login for the chosen Google Cloud project.
Disable shell tracing. The following sends the token through curl's configuration input and
prints only the HTTP result. Repeat with each in-use model from the table.

```bash
set +x
MODEL='gemini-3.1-flash-lite-image'
vertex_token="$(gcloud auth application-default print-access-token)" &&
  printf 'header = "Authorization: Bearer %s"\n' "$vertex_token" |
  curl --config - --silent --show-error --output /dev/null --write-out '%{http_code}\n' \
    --header 'Content-Type: application/json' \
    --data '{"contents":[{"role":"user","parts":[{"text":"Clickmoji configuration check"}]}]}' \
    "https://aiplatform.googleapis.com/v1/projects/${PROJECT_ID}/locations/global/publishers/google/models/${MODEL}:countTokens"
unset vertex_token
```

## Vercel Production settings

| Variable                                 | Value            |
| ---------------------------------------- | ---------------- |
| `GOOGLE_AI_ACCESS`                       | `vertex-oidc`    |
| `GCP_PROJECT_ID`                         | `PROJECT_ID`     |
| `GCP_PROJECT_NUMBER`                     | `PROJECT_NUMBER` |
| `GCP_SERVICE_ACCOUNT_EMAIL`              | `SA_EMAIL`       |
| `GCP_WORKLOAD_IDENTITY_POOL_ID`          | `POOL`           |
| `GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID` | `PROVIDER`       |

Scope all six settings to Production. A change takes effect on a new deployment. Keep the
existing Gemini key setting available for rollback. On the new deployment, verify one approved
normal generation with the usual app account and budget. Check the returned result and the
existing model usage record. In Vercel function logs, `GOOGLE_AI_NOT_CONFIGURED` identifies
missing or invalid settings, and `GOOGLE_AI_LOGIN_UNAVAILABLE` identifies a failed pre-dispatch
login. `GOOGLE_VERTEX_MODEL_REFUSED` with the configured model and HTTP 400, 403, or 404
identifies a Vertex request refusal. If the request is refused, roll back via the setting below.
Before re-enabling Vertex after a 403, confirm that `aiplatform.googleapis.com` is enabled in
`GCP_PROJECT_ID` and that the service account in `GCP_SERVICE_ACCOUNT_EMAIL` holds the project
role granting `aiplatform.endpoints.predict`. A disabled API or a missing IAM permission can also
return 403.

To roll back, unset `GOOGLE_AI_ACCESS` (or set it to `api-key`) and deploy again.

## Local scripts

For local Vertex access, export `GOOGLE_AI_ACCESS=vertex-adc` and `GCP_PROJECT_ID` for a project
where the existing ADC login has prediction permission. The catalogue batch wrapper and
`emoji-generate-batches.ts --execute` use that login without reading a Gemini key or the Keychain.
Dry runs require no credentials or network. Finish a partially completed catalogue batch with the
same access mode it started with because saved conversation turns can contain thought signatures.
