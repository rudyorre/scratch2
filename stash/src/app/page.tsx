"use client";

import { useOrganization, useUser } from "@clerk/nextjs";
import { useQuery } from "convex/react";
import { api } from "../../convex/_generated/api";
import UploadButton from "@/components/upload-button";
import { FileCard } from "@/components/file-card";
import { Id } from "../../convex/_generated/dataModel";
import Image from "next/image";
import { Skeleton } from "@/components/ui/skeleton";
import { useEffect, useState } from "react";

type FileType = {
  _id: Id<"files">;
  _creationTime: number;
  name: string;
  fileId: Id<"_storage">;
  orgId: string;
};

export default function Home() {
  const organization = useOrganization();
  const user = useUser();
  const [showLoading, setShowLoading] = useState(false);

  let orgId: string | undefined = undefined;
  if (organization.isLoaded && user.isLoaded) {
    orgId = organization.organization?.id ?? user.user?.id;
  }

  const files: FileType[] | undefined = useQuery(
    api.files.getFiles,
    orgId ? { orgId } : "skip"
  );

  useEffect(() => {
    let timeoutId: NodeJS.Timeout;
    if (!files) {
      timeoutId = setTimeout(() => setShowLoading(true), 100);
    } else {
      setShowLoading(false);
    }
    return () => clearTimeout(timeoutId);
  }, [files]);

  return (
    <main className="container mx-auto pt-12">
      {FileList(files, showLoading)}
    </main>
  );
}

/**
 * Renders a list of files.
 * 
 * @param files - An array of FileType objects representing the files to be displayed.
 * @param showLoading - A boolean indicating whether to show a loading state.
 * @returns The JSX element representing the file list.
 */
const FileList = (files: FileType[] | undefined, showLoading: boolean) => {
  if (!files && showLoading) {
    return (<>
      <div className="flex justify-between items-center mb-8">
        <Skeleton className="h-8 w-[200px]" />
        <Skeleton className="h-8 w-[100px]" />
      </div>
      <div className="grid grid-cols-4 gap-4">
        {Array.from({ length: 16 }).map((_, i) => (
          <div key={i}>
            <Skeleton className="h-[125px] w-[300px] rounded-xl" />
            <Skeleton className="h-4 w-[300px] mt-1" />
            <Skeleton className="h-4 w-[200px] mt-1" />
          </div>
        ))}
      </div>
    </>);
  }
  if (!files) {
    return null;
  }
  if (files.length === 0) {
    return <div className="flex flex-col gap-8 w-full items-center mt-24">
      <Image src="/empty.svg" alt="No files" width={300} height={300} />
      <div className="text-2xl">You have no files, upload one now.</div>
      <UploadButton />
    </div>
  }
  return (<>
    <div className="flex justify-between items-center mb-8">
      <h1 className="text-4xl font-bold">Your files</h1>
      <UploadButton />
    </div>
    <div className="grid grid-cols-4 gap-4">
      {files.map(file => (
        <FileCard key={file._id} file={file} />
      ))}
    </div>
  </>);
};
