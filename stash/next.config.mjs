/** @type {import('next').NextConfig} */
const nextConfig = {
    images: {
        remotePatterns: [
            {
                hostname: new URL(process.env.NEXT_PUBLIC_CONVEX_URL).hostname,
            },
        ],
    },
};

export default nextConfig;
