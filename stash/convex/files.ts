import { ConvexError, v } from 'convex/values';
import { MutationCtx, QueryCtx, mutation, query } from './_generated/server';
import { getUser } from './users';
import { fileTypes } from './schema';

/**
 * Generates an upload URL for a file.
 * 
 * @param ctx - The context object.
 * @returns The generated upload URL.
 * @throws {ConvexError} If the user is not signed in.
 */
export const generateUploadUrl = mutation(async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
        throw new ConvexError("You must be signed in to upload a file");
    }

    return await ctx.storage.generateUploadUrl();
});

/**
 * Checks if a user has access to an organization.
 * @param {QueryCtx | MutationCtx} ctx - The query or mutation context.
 * @param {string} tokenIdentifier - The token identifier of the user.
 * @param {string} orgId - The ID of the organization.
 * @returns {Promise<boolean>} - A promise that resolves to a boolean indicating whether the user
 * has access to the organization.
 */
const hasAccessToOrg = async (
    ctx: QueryCtx | MutationCtx,
    tokenIdentifier: string,
    orgId: string
) => {
    const user = await getUser(ctx, tokenIdentifier);
    const hasAccess =
        user.orgIds.includes(orgId) ||
        user.tokenIdentifier.includes(orgId);
    return hasAccess
};

/**
 * Creates a file with the specified name and organization ID.
 * 
 * @param name - The name of the file.
 * @param orgId - The ID of the organization.
 * @throws {ConvexError} If the user is not signed in or does not have permission to create a file.
 */
export const createFile = mutation({
    args: {
        name: v.string(),
        fileId: v.id("_storage"),
        orgId: v.string(),
        type: fileTypes,
    },
    async handler(ctx, args) {
        const identity = await ctx.auth.getUserIdentity();
        if (!identity) {
            throw new ConvexError("You must be signed in to create a file");
        }

        const hasAccess = await hasAccessToOrg(ctx, identity.tokenIdentifier, args.orgId);
        if (!hasAccess) {
            throw new ConvexError(
                "You do not have permission to create a file in this organization"
            );
        }

        await ctx.db.insert("files", {
            name: args.name,
            fileId: args.fileId,
            orgId: args.orgId,
            type: args.type,
        });
    }
});

/**
 * Retrieves a list of files based on the provided query parameters.
 *
 * @param {string} orgId - The ID of the organization.
 * @returns {Promise<Array<File>>} - A promise that resolves to an array of files.
 * @throws {ConvexError} - If the user does not have permission to create a file in the
 * organization.
 */
export const getFiles = query({
    args: {
        orgId: v.string(),
    },
    async handler(ctx, args) {
        const identity = await ctx.auth.getUserIdentity();
        if (!identity) {
            return [];
        }

        const hasAccess = await hasAccessToOrg(ctx, identity.tokenIdentifier, args.orgId);
        if (!hasAccess) {
            throw new ConvexError(
                "You do not have permission to create a file in this organization"
            );
        }

        return ctx.db
            .query("files")
            .withIndex("by_orgId", q => q.eq("orgId", args.orgId))
            .collect();
    }
});

/**
 * Deletes a file.
 * @param fileId - The ID of the file to delete.
 * @throws {ConvexError} If the user is not signed in, the file does not exist, or the user does not have permission to delete the file.
 */
export const deleteFile = mutation({
    args: { fileId: v.id("files") },
    async handler(ctx, args) {
        const identity = await ctx.auth.getUserIdentity();
        if (!identity) {
            throw new ConvexError("You must be signed in to delete a file");
        }

        const file = await ctx.db.get(args.fileId);
        if (!file) {
            throw new ConvexError("File does not exist");
        }

        const hasAccess = await hasAccessToOrg(ctx, identity.tokenIdentifier, file.orgId);
        if (!hasAccess) {
            throw new ConvexError(
                "You do not have permission to delete this file"
            );
        }

        await ctx.db.delete(args.fileId);
    },
});