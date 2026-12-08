<h1 align="center">stashdrive</h1>

<p align="center">
    <img src="https://img.shields.io/badge/TypeScript-%23007ACC.svg?style=flat&logo=typescript&logoColor=white" />
    <img src="https://img.shields.io/badge/Next-black?style=flat&logo=next.js&logoColor=white" />
    <img src="https://img.shields.io/badge/Tailwind-%2338B2AC.svg?style=flat&logo=tailwind-css&logoColor=white" />
    <img src="https://img.shields.io/badge/Convex-F35B04?style=flat&logoColor=white" />
    <img src="https://img.shields.io/badge/Clerk-6C47FF?style=flat&logo=clerk&logoColor=white" />
</p>

<p align="center">
    A cloud file storage app with personal and organization workspaces.
</p>

## Features
- Upload, preview, download, and delete files (images, PDFs, CSVs)
- Personal and organization-scoped workspaces powered by Clerk auth and webhooks
- Real-time file sync and storage backed by Convex
- Delayed skeleton loaders to avoid layout flash on fast loads

<p align="center">
    <img src="assets/screenshot.png" alt="stashdrive" width="100%" />
</p>

## Getting Started

Install dependencies and run both the Convex backend and Next.js dev server:

```bash
npm install
npx convex dev
npm run dev
```

Required environment variables:
- `.env.local`: `NEXT_PUBLIC_CONVEX_URL`, `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY`, `CLERK_SECRET_KEY`
- Convex dashboard: `CLERK_WEBHOOK_SECRET`
