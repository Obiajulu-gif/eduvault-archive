"use client";

import Image from "next/image";
import { useState, useEffect, useRef } from "react";
import {
  FaCloudUploadAlt,
  FaCheck,
  FaArrowRight,
  FaArrowLeft,
  FaFileAlt,
  FaTags,
  FaDollarSign,
  FaEye,
  FaSpinner,
  FaExternalLinkAlt,
  FaExclamationTriangle,
} from "react-icons/fa";
import { useAccount, useWriteContract, useWaitForTransactionReceipt, useSwitchChain } from "wagmi";
import { celoSepolia } from "wagmi/chains";
import { isChainSupported, isUploadChain, UPLOAD_CHAIN } from "@/lib/web3/chains";

import { useWallet } from "@/hooks/useWallet";
import { validateThumbnail } from "@/lib/upload/validateThumbnail";
import { useCreateMaterial, useUploadFile } from "@/hooks/api/useMaterials";
import TransactionStatusPanel from "@/components/transactions/TransactionStatusPanel";
import { useTransactionCenter } from "@/providers/TransactionProvider";
import { TransactionStatus } from "@/lib/transactions/transaction";
import { useDraftAutosave } from "@/hooks/useDraftAutosave";

const STEPS = [
  { id: 1, title: "Upload Files", icon: FaFileAlt, description: "Add your document and thumbnail" },
  { id: 2, title: "Details", icon: FaTags, description: "Title and description" },
  { id: 3, title: "Pricing & Rights", icon: FaDollarSign, description: "Set price and usage rights" },
  { id: 4, title: "Review & Publish", icon: FaEye, description: "Review and publish to the marketplace" },
];

export default function UploadWizard() {
  const { address } = useWallet();
  const { chainId } = useAccount();

  const [currentStep, setCurrentStep] = useState(1);

  // Form state
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [category, setCategory] = useState("");
  const [subject, setSubject] = useState("");
  const [price, setPrice] = useState("");
  const [usageRights, setUsageRights] = useState("Standard License (download only)");
  const [visibility, setVisibility] = useState("public");
  const [docFile, setDocFile] = useState(null);
  const [docFileName, setDocFileName] = useState(null);
  const [thumbFile, setThumbFile] = useState(null);
  const [thumbPreview, setThumbPreview] = useState(null);

  // Taxonomy state
  const [categories, setCategories] = useState([]);
  const [taxonomySubjects, setTaxonomySubjects] = useState([]);

  // Workflow state
  const [workflowState, setWorkflowState] = useState("idle"); // idle | uploading | publishing | success | failed
  const [error, setError] = useState(null);
  const [errorType, setErrorType] = useState(null);
  const [publishResult, setPublishResult] = useState(null);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [switchingChain, setSwitchingChain] = useState(false);

  const chainMismatch = address && chainId && !isUploadChain(chainId);

  const uploadFileMutation = useUploadFile();
  const createMaterialMutation = useCreateMaterial();
  const {
    activeTransaction,
    beginTransaction,
    markStatus,
    confirmTransaction,
    failTransaction,
    clearTransaction,
  } = useTransactionCenter();


  useEffect(() => {
    async function loadTaxonomy() {
      try {
        const res = await fetch("/api/subjects");
        if (res.ok) {
          const data = await res.json();
          setCategories(data.categories || []);
          setTaxonomySubjects(data.subjects || []);
        }
      } catch {
        // Non-critical — dropdowns stay empty
      }
    }
    loadTaxonomy();
  }, []);

  const handleDocChange = (e) => {
    const file = e.target.files?.[0];
    if (file) {
      setDocFile(file);
      setDocFileName(file.name);
    }
  };

  // Object URLs must be revoked when replaced or on unmount, or every
  // selected thumbnail leaks its blob for the lifetime of the page.
  const thumbUrlRef = useRef(null);

  const replaceThumbPreview = (url) => {
    if (thumbUrlRef.current) URL.revokeObjectURL(thumbUrlRef.current);
    thumbUrlRef.current = url;
    setThumbPreview(url);
  };

  useEffect(() => () => {
    if (thumbUrlRef.current) URL.revokeObjectURL(thumbUrlRef.current);
  }, []);

  const handleThumbChange = (e) => {
    const file = e.target.files?.[0];
    if (file) {
      setThumbFile(file);
      replaceThumbPreview(URL.createObjectURL(file));
    }
  };

  useEffect(() => () => {
    if (thumbPreview) URL.revokeObjectURL(thumbPreview);
  }, [thumbPreview]);

  // ---- Draft autosave (issue #340) -----------------------------------------
  // Persist the in-progress resource draft, surface autosave status, and restore
  // it after a page refresh. Files (doc/thumb) cannot be serialized into a
  // draft, so only the text/select fields are saved.
  const draftValue = {
    title,
    description,
    category,
    subject,
    price,
    usageRights,
    visibility,
    currentStep,
  };

  const {
    status: draftStatus,
    lastSavedAt,
    error: draftError,
    clear: clearDraft,
    conflict: draftConflict,
    resolveConflict: resolveDraftConflict,
  } = useDraftAutosave({
      draftId: address ? `creator-material:${address}` : "creator-material:anonymous",
      value: draftValue,
      endpoint: "/api/creator/materials/draft",
      onRestore: (v) => {
        if (!v) return;
        if (typeof v.title === "string") setTitle(v.title);
        if (typeof v.description === "string") setDescription(v.description);
        if (typeof v.category === "string") setCategory(v.category);
        if (typeof v.subject === "string") setSubject(v.subject);
        if (typeof v.price !== "undefined") setPrice(v.price);
        if (typeof v.usageRights === "string") setUsageRights(v.usageRights);
        if (typeof v.visibility === "string") setVisibility(v.visibility);
        if (typeof v.currentStep === "number") {
          setCurrentStep(Math.min(Math.max(v.currentStep, 1), STEPS.length));
        }
      },
    });

  // Discard the saved draft once the material is successfully published.
  useEffect(() => {
    if (workflowState === "success") clearDraft();
  }, [workflowState, clearDraft]);

  const removeThumbnail = () => {
    setThumbFile(null);
    setThumbPreview(null);
  };

  const validateStep = (step) => {
    switch (step) {
      case 1:
        if (!docFile) {
          setError("Please upload a document file.");
          return false;
        }
        if (docFile.size > 10 * 1024 * 1024) {
          setError("Document file size exceeds the 10MB limit. Please select a smaller file.");
          return false;
        }
        const docExt = docFile.name.substring(docFile.name.lastIndexOf(".")).toLowerCase();
        const ALLOWED_DOC_EXTENSIONS = [".pdf", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx", ".txt", ".zip"];
        if (!ALLOWED_DOC_EXTENSIONS.includes(docExt)) {
          setError("Unsupported file format. Please upload a PDF, Word, Excel, PowerPoint, Text, or ZIP file.");
          return false;
        }
        {
          const thumbCheck = validateThumbnail(thumbFile);
          if (!thumbCheck.ok) {
            setError(thumbCheck.error);
            return false;
          }
        }
        return true;
      case 2:
        if (!title.trim()) {
          setError("Please enter a document title.");
          return false;
        }
        return true;
      case 3:
        return true; // All fields optional
      case 4:
        return true; // Review step
      default:
        return true;
    }
  };

  const handleNext = () => {
    setError(null);
    setErrorType(null);

    if (validateStep(currentStep)) {
      if (currentStep < STEPS.length) {
        setCurrentStep(currentStep + 1);
      }
    }
  };

  const handlePrevious = () => {
    setError(null);
    if (currentStep > 1) {
      setCurrentStep(currentStep - 1);
    }
  };

  const handleSwitchChain = async () => {
    setError(null);
    setSwitchingChain(true);
    try {
      await switchChainAsync({ chainId: celoSepolia.id });
    } catch (err) {
      if (err.code === "ACTION_REJECTED" || err.message?.includes("User rejected")) {
        setError("Network switch was rejected. Please switch to Stellar Testnet to publish.");
        setErrorType("chain");
      } else if (err.message?.includes("does not support")) {
        setError("Your wallet does not support switching to Stellar Testnet. Please switch manually.");
        setErrorType("chain");
      } else {
        setError(err.message || "Failed to switch network. Please try manually.");
        setErrorType("chain");
      }
    } finally {
      setSwitchingChain(false);
    }
  };


  const handleSubmit = async () => {
    setError(null);
    setErrorType(null);

    if (!address) {
      setError("Please connect your wallet to publish your material.");
      setErrorType("wallet");
      return;
    }

    if (chainMismatch) {
      setError(`Please switch to Stellar Testnet before publishing. Use the network switch button above.`);
      setErrorType("chain");
      return;
    }


    if (chainMismatch) {
      setError(`Please switch to ${celoSepolia.name} before publishing. Use the network switch button above.`);
      setErrorType("chain");
      return;
    }

    setWorkflowState("uploading");
    setUploadProgress(0);
    beginTransaction({
      scope: "publish",
      title: "Publishing material",
      message: "Uploading files and preparing your listing.",
    });

    try {
      // Simulate progress for UX
      const progressInterval = setInterval(() => {
        setUploadProgress((prev) => Math.min(prev + 20, 80));
      }, 300);

      // 1️⃣ Prepare FormData
      const formData = new FormData();
      formData.append("file", docFile);
      if (thumbFile) formData.append("thumbnail", thumbFile);
      formData.append("name", title);
      formData.append("description", description);
      formData.append("price", price);
      formData.append("usageRights", usageRights);
      formData.append("visibility", visibility);
      formData.append("owner", address);
      if (category) formData.append("category", category);
      if (subject) formData.append("subject", subject);

      // 2️⃣ Upload to backend using shared service with retry logic
      let uploadData;
      let attempt = 0;
      const maxAttempts = 3;
      const initialDelay = 1000;

      while (true) {
        attempt++;
        try {
          uploadData = await uploadFileMutation.mutateAsync(formData);

          if (uploadData?.metadata) {
            break; // Success!
          }
          throw new Error("File upload failed: No metadata returned");
        } catch (err) {
          const isRetriableStatus = !err.status || [429, 500, 502, 503, 504].includes(err.status);
          if (attempt >= maxAttempts || !isRetriableStatus) {
            throw err;
          }
        }

        const backoffDelay = initialDelay * Math.pow(2, attempt - 1);
        console.warn(`Upload attempt ${attempt} failed. Retrying in ${backoffDelay}ms...`);
        setError(`Upload attempt ${attempt} failed. Retrying...`);
        await new Promise((resolve) => setTimeout(resolve, backoffDelay));
        setError(null);
      }

      clearInterval(progressInterval);
      setUploadProgress(100);

      // 3️⃣ Persist the material listing
      setWorkflowState("publishing");
      markStatus(TransactionStatus.PendingConfirmation, {
        title: "Saving listing",
        message: "Registering your material in the marketplace.",
      });

      const savedData = await createMaterialMutation.mutateAsync({
        title,
        description,
        price: price ? Number(price) : 0,
        usageRights,
        visibility,
        category: category || undefined,
        subject: subject || undefined,
        storageKey: uploadData.storageKey,
        thumbnail: uploadData.image || null,
        metadataUrl: uploadData.metadata,
      });

      setPublishResult({
        materialId: savedData.materialId || savedData.id || savedData._id,
      });
      setWorkflowState("success");
      confirmTransaction({
        title: "Material published",
        message: "Your material is now available in the marketplace.",
      });
    } catch (err) {
      console.error("Upload Error:", err);
      let friendlyError = err?.message || "Upload failed. Please try again.";
      if (friendlyError.includes("exceeds the 10MB limit")) {
        friendlyError = "The selected document exceeds the 10MB limit. Please choose a smaller file.";
      } else if (friendlyError.includes("exceeds the 5MB limit")) {
        friendlyError = "The selected thumbnail exceeds the 5MB limit. Please choose a smaller image.";
      } else if (friendlyError.includes("Unsupported file type") || friendlyError.includes("Unsupported file format")) {
        friendlyError = "The file type is not supported. Please upload a PDF, Word document, Excel sheet, PowerPoint presentation, text file, or ZIP archive.";
      } else if (friendlyError.includes("Unsupported thumbnail type")) {
        friendlyError = "The thumbnail image format is not supported. Please use JPG, PNG, or WEBP.";
      } else if (friendlyError.includes("fetch") || friendlyError.includes("Failed to fetch") || friendlyError.toLowerCase().includes("network")) {
        friendlyError = "Network error: Could not reach the upload server. Please check your internet connection.";
      } else if (friendlyError.toLowerCase().includes("too many requests") || friendlyError.toLowerCase().includes("rate limit") || friendlyError.includes("429")) {
        friendlyError = "Rate limit exceeded: You've made too many requests. Please wait a bit and try again.";
      }
      setError(friendlyError);
      setErrorType("upload");
      setWorkflowState("failed");
      failTransaction(err instanceof Error ? err : new Error(String(err)), {
        title: "Publish failed",
        message: friendlyError,
        retryable: true,
      });
    }
  };

  const handleReset = () => {
    setTitle("");
    setDescription("");
    setCategory("");
    setSubject("");
    setPrice("");
    setUsageRights("Standard License (download only)");
    setVisibility("public");
    setDocFile(null);
    setDocFileName(null);
    setThumbFile(null);
    replaceThumbPreview(null);
    setCurrentStep(1);
    setWorkflowState("idle");
    setError(null);
    setErrorType(null);
    setPublishResult(null);
    setUploadProgress(0);
    clearTransaction();
  };

  const isSubmitting = workflowState === "uploading" || workflowState === "publishing";

  // Success State
  if (workflowState === "success" && publishResult) {
    return (
      <div className="bg-white border border-gray-200 rounded-xl p-8 shadow-sm max-w-xl mx-auto my-4 text-center">
        <div className="w-16 h-16 bg-green-100 rounded-full flex items-center justify-center mx-auto mb-4 animate-bounce">
          <FaCheck className="text-green-600 text-2xl" aria-hidden="true" />
        </div>
        <h2 className="text-2xl font-bold text-gray-900 mb-2">Successfully Published!</h2>
        <p className="text-sm text-gray-600 mb-6">
          Your educational material has been uploaded and registered in our marketplace.
        </p>

        {/* Material Preview Card */}
        <div className="border border-gray-200 rounded-xl p-4 mb-6 bg-gray-50 flex items-center gap-4 text-left">
          {thumbPreview ? (
            <Image
              src={thumbPreview}
              alt="Published Material"
              width={64}
              height={64}
              unoptimized
              className="rounded-lg object-cover border border-gray-200"
            />
          ) : (
            <div className="w-16 h-16 bg-blue-50 text-blue-500 rounded-lg flex items-center justify-center border border-gray-200">
              <FaFileAlt className="text-2xl" aria-hidden="true" />
            </div>
          )}
          <div className="flex-1 min-w-0">
            <h4 className="text-base font-semibold text-gray-800 truncate">{title}</h4>
            <p className="text-xs text-gray-500 line-clamp-1 mt-0.5">{description || "No description provided."}</p>
            <div className="flex gap-4 mt-2 text-xs font-semibold text-gray-700">
              <span>Price: {price > 0 ? `${price} XLM` : "Free"}</span>
              <span>Rights: {usageRights}</span>
            </div>
          </div>
        </div>

        {/* Actions */}
        <div className="flex flex-col sm:flex-row gap-3 justify-center">
          <a
            href="/dashboard/my-materials"
            className="px-6 py-2.5 bg-blue-600 hover:bg-blue-700 text-white rounded-lg transition font-medium text-sm text-center shadow-sm"
          >
            View My Materials
          </a>
          <button
            onClick={handleReset}
            className="px-6 py-2.5 border border-gray-300 hover:bg-gray-50 text-gray-700 rounded-lg transition font-medium text-sm text-center"
          >
            Upload Another
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="bg-white border border-gray-200 rounded-xl shadow-sm">
      {/* Progress Header */}
      <div className="border-b border-gray-200 p-6">
        <h2 className="text-xl font-bold mb-4">Publish Educational Material</h2>

        {/* Autosave status (issue #340) */}
        <div className="mb-4" aria-live="polite">
          {draftStatus === "saving" && (
            <p className="text-xs text-gray-500">Saving draft…</p>
          )}
          {draftStatus === "saved" && (
            <p className="text-xs text-green-600">
              Draft autosaved{lastSavedAt ? ` at ${lastSavedAt.toLocaleTimeString()}` : ""}.
              Restored automatically after refresh.
            </p>
          )}
          {draftStatus === "error" && (
            <p className="text-xs text-red-600">
              Could not save draft: {draftError || "unknown error"}. Your latest changes are kept in this browser.
            </p>
          )}
          {draftStatus === "conflict" && draftConflict && (
            <div className="text-xs text-amber-700" role="alert">
              <p>
                This draft was also changed in another tab ({draftConflict.fields.join(", ")}). Choose which
                version to keep; nothing is overwritten until you do.
              </p>
              <div className="mt-2 flex gap-2">
                <button
                  type="button"
                  className="rounded border border-amber-600 px-2 py-1"
                  onClick={() => resolveDraftConflict("local")}
                >
                  Keep my changes
                </button>
                <button
                  type="button"
                  className="rounded border border-gray-400 px-2 py-1"
                  onClick={() => resolveDraftConflict("remote")}
                >
                  Use other tab&apos;s version
                </button>
              </div>
            </div>
          )}
          {(draftStatus === "idle" || draftStatus === "restoring") && (
            <p className="text-xs text-gray-400">Your draft is saved automatically as you type.</p>
          )}
        </div>

        {/* Step Indicators */}
        <div className="flex items-center justify-between mb-2" role="list" aria-label="Upload steps">
          {STEPS.map((step, index) => {
            const Icon = step.icon;
            const isActive = step.id === currentStep;
            const isCompleted = step.id < currentStep;

            return (
              <div key={step.id} className="flex-1 flex items-center" role="listitem">
                {/* Step Circle */}
                <div className="flex flex-col items-center">
                  <div
                    aria-current={isActive ? "step" : undefined}
                    className={`w-10 h-10 rounded-full flex items-center justify-center transition ${
                      isCompleted
                        ? "bg-green-600 text-white"
                        : isActive
                        ? "bg-blue-600 text-white"
                        : "bg-gray-200 text-gray-600"
                    }`}
                  >
                    {isCompleted ? <FaCheck aria-hidden="true" /> : <Icon className="text-sm" aria-hidden="true" />}
                  </div>
                  <p className={`text-xs mt-2 font-medium ${
                    isActive ? "text-blue-600" : isCompleted ? "text-green-600" : "text-gray-500"
                  }`}>
                    {step.title}
                  </p>
                </div>

                {/* Connector Line */}
                {index < STEPS.length - 1 && (
                  <div aria-hidden="true" className={`flex-1 h-0.5 mx-2 ${
                    step.id < currentStep ? "bg-green-600" : "bg-gray-200"
                  }`} />
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* Error Alert */}
      {error && (
        <div role="alert" aria-live="assertive" className="mx-6 mt-4 p-3 bg-red-50 border border-red-200 rounded-md">
          <p className="text-red-600 text-sm">{error}</p>
        </div>
      )}

      <div className="px-6 mt-4">
        <TransactionStatusPanel
          transaction={activeTransaction}
          onRetry={handleSubmit}
          onClear={clearTransaction}
        />
      </div>

      {/* Step Content */}
      <div className={`p-6 min-h-[400px] ${isSubmitting ? 'flex flex-col justify-center items-center' : ''}`}>
        {workflowState === "uploading" && (
          <div className="w-full max-w-md text-center py-8 space-y-6">
            <div className="relative flex justify-center items-center">
              <div className="w-24 h-24 bg-blue-50 text-blue-600 rounded-full flex items-center justify-center animate-pulse mx-auto">
                <FaCloudUploadAlt className="text-4xl animate-bounce" aria-hidden="true" />
              </div>
              <div className="absolute inset-0 rounded-full border-4 border-blue-100 border-t-blue-600 animate-spin w-24 h-24 mx-auto"></div>
            </div>

            <div className="space-y-2">
              <h3 className="text-xl font-bold text-gray-900">Uploading Material</h3>
              <p className="text-sm text-gray-600">Uploading your document and thumbnail to decentralized IPFS storage...</p>
            </div>

            {/* Progress Bar */}
            <div className="space-y-1 w-full">
              <div
                className="w-full bg-gray-100 rounded-full h-3 overflow-hidden border border-gray-200 shadow-inner"
                role="progressbar"
                aria-valuenow={uploadProgress}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-label="Upload progress"
              >
                <div
                  className="bg-gradient-to-r from-blue-500 to-indigo-600 h-full rounded-full transition-all duration-300 ease-out"
                  style={{ width: `${uploadProgress}%` }}
                ></div>
              </div>
              <div className="flex justify-between text-xs font-semibold text-gray-500 px-1">
                <span>Storing files...</span>
                <span>{uploadProgress}%</span>
              </div>
            </div>
          </div>
        )}

        {workflowState === "publishing" && (
          <div className="w-full max-w-md text-center py-8 space-y-6">
            <div className="relative flex justify-center items-center">
              <div className="w-24 h-24 bg-purple-50 text-purple-600 rounded-full flex items-center justify-center animate-pulse mx-auto">
                <FaSpinner className="text-4xl animate-spin" aria-hidden="true" />
              </div>
              <div className="absolute inset-0 rounded-full border-4 border-purple-100 border-t-purple-600 animate-spin w-24 h-24 mx-auto"></div>
            </div>

            <div className="space-y-2">
              <h3 className="text-xl font-bold text-gray-900">Saving Your Listing</h3>
              <p className="text-sm text-gray-600">Registering your material in the marketplace...</p>
            </div>
          </div>
        )}

        {!isSubmitting && (
          <>
            {/* Step 1: Upload Files */}
            {currentStep === 1 && (
              <div className="space-y-6">
                <div>
                  <h3 className="text-lg font-semibold mb-2">Upload Your Document</h3>
                  <p className="text-sm text-gray-600 mb-4">
                    Upload your lecture notes, projects, or study materials. Supported formats: PDF, DOCX, PPTX, ZIP (max 10MB).
                  </p>
                </div>

                <div className="border-2 border-dashed border-gray-300 rounded-lg p-8 text-center hover:border-blue-400 transition">
                  <input
                    type="file"
                    id="file-upload"
                    className="hidden"
                    onChange={handleDocChange}
                    accept=".pdf,.doc,.docx,.ppt,.pptx,.zip"
                    aria-describedby="file-upload-hint"
                    aria-required="true"
                  />
                  <label htmlFor="file-upload" className="cursor-pointer flex flex-col items-center">
                    <FaCloudUploadAlt className="text-5xl text-blue-500 mb-3" aria-hidden="true" />
                    <p className="text-base font-medium text-gray-800 mb-1">
                      {docFileName || "Tap to Upload Document"}
                    </p>
                    <p id="file-upload-hint" className="text-sm text-gray-500 mb-4">
                      {docFileName ? "Click to change file" : ".pdf, .docx, .pptx, .zip | 10MB max"}
                    </p>
                    <span className="px-6 py-2 bg-blue-600 text-white rounded-md hover:bg-blue-700">
                      Choose File
                    </span>
                  </label>
                </div>

                <div>
                  <label htmlFor="thumbnail-upload" className="block text-sm font-medium mb-2">Thumbnail Image (Optional)</label>
                  <p id="thumbnail-upload-hint" className="mb-2 text-xs text-gray-500">JPG, PNG, or WEBP up to 5MB. Preview your cover before publishing.</p>
                  <div className="flex flex-wrap items-center gap-4">
                    <input
                      type="file"
                      id="thumbnail-upload"
                      accept="image/jpeg,image/png,image/webp"
                      onChange={handleThumbChange}
                      aria-describedby="thumbnail-upload-hint"
                      className="text-sm"
                    />
                    {thumbPreview && (
                      <div className="space-y-2" aria-live="polite">
                        <Image src={thumbPreview} alt={`Thumbnail preview for ${thumbFile?.name || "selected cover"}`} width={160} height={90} unoptimized className="aspect-video rounded-lg border object-cover" />
                        <div className="flex items-center justify-between gap-3 text-xs text-gray-600">
                          <span className="max-w-32 truncate" title={thumbFile?.name}>{thumbFile?.name}</span>
                          <button type="button" onClick={removeThumbnail} className="font-medium text-red-600 hover:text-red-700">Remove</button>
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )}

            {/* Step 2: Details */}
            {currentStep === 2 && (
              <div className="space-y-5">
                <div>
                  <h3 className="text-lg font-semibold mb-2">Material Details</h3>
                  <p className="text-sm text-gray-600 mb-4">
                    Provide a clear title and description to help students discover your material.
                  </p>
                </div>

                <div>
                  <label htmlFor="material-title" className="block text-sm font-medium mb-2">Document Title *</label>
                  <input
                    type="text"
                    id="material-title"
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    placeholder="e.g. ECO 304 - Development Economics Lecture Notes"
                    aria-required="true"
                    className="w-full border border-gray-300 rounded-md px-3 py-2 text-sm focus:ring-2 focus:ring-blue-100 focus:border-blue-500"
                  />
                </div>

                <div>
                  <label htmlFor="material-description" className="block text-sm font-medium mb-2">Short Description</label>
                  <textarea
                    id="material-description"
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                    placeholder="Comprehensive lecture notes covering key development theories and examples."
                    rows={4}
                    className="w-full border border-gray-300 rounded-md px-3 py-2 text-sm resize-none focus:ring-2 focus:ring-blue-100 focus:border-blue-500"
                  />
                </div>

                <div>
                  <label htmlFor="material-category" className="block text-sm font-medium mb-2">Category</label>
                  <select
                    id="material-category"
                    value={category}
                    onChange={(e) => { setCategory(e.target.value); setSubject(""); }}
                    className="w-full border border-gray-300 rounded-md px-3 py-2 text-sm focus:ring-2 focus:ring-blue-100 focus:border-blue-500"
                  >
                    <option value="">Select a category</option>
                    {categories.map((cat) => (
                      <option key={cat.id} value={cat.id}>{cat.label}</option>
                    ))}
                  </select>
                </div>

                <div>
                  <label htmlFor="material-subject" className="block text-sm font-medium mb-2">Subject</label>
                  <select
                    id="material-subject"
                    value={subject}
                    onChange={(e) => setSubject(e.target.value)}
                    disabled={!category}
                    aria-describedby={!category ? "material-subject-hint" : undefined}
                    className="w-full border border-gray-300 rounded-md px-3 py-2 text-sm focus:ring-2 focus:ring-blue-100 focus:border-blue-500 disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    <option value="">Select a subject</option>
                    {taxonomySubjects
                      .filter((s) => !category || s.categoryId === category)
                      .map((s) => (
                        <option key={s.id} value={s.label}>{s.label}</option>
                      ))}
                  </select>
                  {!category && (
                    <p id="material-subject-hint" className="text-xs text-gray-400 mt-1">Select a category first</p>
                  )}
                </div>
              </div>
            )}

            {/* Step 3: Pricing & Rights */}
            {currentStep === 3 && (
              <div className="space-y-5">
                <div>
                  <h3 className="text-lg font-semibold mb-2">Pricing & Usage Rights</h3>
                  <p className="text-sm text-gray-600 mb-4">
                    Set your price and define how others can use your material.
                  </p>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label htmlFor="material-price" className="block text-sm font-medium mb-2">Price (XLM) - Optional</label>
                    <input
                      type="number"
                      id="material-price"
                      value={price}
                      onChange={(e) => setPrice(e.target.value)}
                      placeholder="0.00"
                      aria-describedby="material-price-hint"
                      className="w-full border border-gray-300 rounded-md px-3 py-2 text-sm focus:ring-2 focus:ring-blue-100 focus:border-blue-500"
                    />
                    <p id="material-price-hint" className="text-xs text-gray-500 mt-1">Leave empty for free material</p>
                  </div>

                  <div>
                    <label htmlFor="material-usage-rights" className="block text-sm font-medium mb-2">Usage Rights</label>
                    <select
                      id="material-usage-rights"
                      value={usageRights}
                      onChange={(e) => setUsageRights(e.target.value)}
                      className="w-full border border-gray-300 rounded-md px-3 py-2 text-sm focus:ring-2 focus:ring-blue-100 focus:border-blue-500"
                    >
                      <option>Standard License (download only)</option>
                      <option>Creative Commons</option>
                      <option>Private Use Only</option>
                    </select>
                  </div>
                </div>

                <fieldset>
                  <legend className="block text-sm font-medium mb-2">Visibility</legend>
                  <div className="space-y-2">
                    <label className="flex items-start gap-2 p-3 border border-gray-200 rounded-md cursor-pointer hover:bg-gray-50">
                      <input
                        type="radio"
                        name="visibility"
                        checked={visibility === "public"}
                        onChange={() => setVisibility("public")}
                        className="accent-blue-600 mt-0.5"
                      />
                      <div>
                        <p className="text-sm font-medium">Public</p>
                        <p className="text-xs text-gray-600">Anyone can view or download</p>
                      </div>
                    </label>
                    <label className="flex items-start gap-2 p-3 border border-gray-200 rounded-md cursor-pointer hover:bg-gray-50">
                      <input
                        type="radio"
                        name="visibility"
                        checked={visibility === "private"}
                        onChange={() => setVisibility("private")}
                        className="accent-blue-600 mt-0.5"
                      />
                      <div>
                        <p className="text-sm font-medium">Private</p>
                        <p className="text-xs text-gray-600">Only you and invited users can access</p>
                      </div>
                    </label>
                  </div>
                </fieldset>
              </div>
            )}

            {/* Step 4: Review & Publish */}
            {currentStep === 4 && (
              <div className="space-y-5">
                <div>
                  <h3 className="text-lg font-semibold mb-2">Review & Publish</h3>
                  <p className="text-sm text-gray-600 mb-4">
                    Review your material details before publishing to the marketplace.
                  </p>
                </div>

                <div className="bg-gray-50 border border-gray-200 rounded-lg p-4 space-y-3">
                  <div>
                    <p className="text-xs text-gray-500 mb-1">Document</p>
                    <p className="text-sm font-medium">{docFileName}</p>
                  </div>
                  {thumbPreview && (
                    <div>
                      <p className="text-xs text-gray-500 mb-1">Thumbnail</p>
                      <Image
                        src={thumbPreview}
                        alt="Thumbnail preview"
                        width={80}
                        height={80}
                        unoptimized
                        className="rounded object-cover"
                      />
                    </div>
                  )}
                  {category && (
                    <div>
                      <p className="text-xs text-gray-500 mb-1">Category</p>
                      <p className="text-sm font-medium">
                        {categories.find((c) => c.id === category)?.label || category}
                      </p>
                    </div>
                  )}
                  {subject && (
                    <div>
                      <p className="text-xs text-gray-500 mb-1">Subject</p>
                      <p className="text-sm font-medium">{subject}</p>
                    </div>
                  )}
                  <div>
                    <p className="text-xs text-gray-500 mb-1">Title</p>
                    <p className="text-sm font-medium">{title}</p>
                  </div>
                  {description && (
                    <div>
                      <p className="text-xs text-gray-500 mb-1">Description</p>
                      <p className="text-sm text-gray-700">{description}</p>
                    </div>
                  )}
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <p className="text-xs text-gray-500 mb-1">Price</p>
                      <p className="text-sm font-medium">{price ? `${price} XLM` : "Free"}</p>
                    </div>
                    <div>
                      <p className="text-xs text-gray-500 mb-1">Usage Rights</p>
                      <p className="text-sm font-medium">{usageRights}</p>
                    </div>
                  </div>
                  <div>
                    <p className="text-xs text-gray-500 mb-1">Visibility</p>
                    <p className="text-sm font-medium capitalize">{visibility}</p>
                  </div>
                </div>

                <div className="bg-blue-50 border border-blue-200 rounded-lg p-4">
                  <p className="text-sm text-blue-800">
                    <strong>Note:</strong> Publishing will mint your material as an NFT on the blockchain. XLM transaction fees will apply.
                  </p>
                </div>
              </div>
            )}
          </>
        )}
      </div>

      {/* Footer Navigation */}
      {!isSubmitting && (
        <div className="border-t border-gray-200 p-6 flex justify-between">
          <button
            type="button"
            onClick={handlePrevious}
            disabled={currentStep === 1}
            className="px-5 py-2 border border-gray-300 text-gray-700 rounded-md hover:bg-gray-50 transition text-sm font-medium disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-2"
          >
            <FaArrowLeft className="text-xs" aria-hidden="true" />
            Previous
          </button>

          {currentStep < STEPS.length ? (
            <button
              type="button"
              onClick={handleNext}
              className="px-5 py-2 bg-blue-600 text-white rounded-md hover:bg-blue-700 transition text-sm font-medium disabled:opacity-50 flex items-center gap-2"
            >
              Next
              <FaArrowRight className="text-xs" aria-hidden="true" />
            </button>
          ) : (
            <button
              type="button"
              onClick={handleSubmit}
              disabled={isSubmitting || !address}
              className="px-6 py-2 bg-green-600 text-white rounded-md hover:bg-green-700 transition text-sm font-medium disabled:opacity-50 flex items-center gap-2"
            >
              Publish Material
              <FaArrowRight className="text-xs" aria-hidden="true" />
            </button>
          )}
        </div>
      )}
    </div>
  );
}
