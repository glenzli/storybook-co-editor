import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { localizeAppError } from '../../i18n';
import type { StudioDockProps } from '../../storyboard/contract';
import {
  applyStyleProfile, cancelStyleFit, continueStyleFit, getStyleFitJob, importStyleProfile, listStyleFitJobs, listStyleProfiles,
  matchingStyleProfile, preferredStyleFitJob, removeStyleProfile, saveCurrentStyleProfile, saveStyleFitProfile,
  startStyleFit, stylePromptDigest, type StyleFitJob, type StyleFitStartOptions, type StyleProfileSummary,
} from './styleToolsApi';

export function useStudioStyleTools(getProps: () => StudioDockProps, workspaceId: string, prompt: string, visible: boolean) {
  const [profiles, setProfiles] = useState<StyleProfileSummary[]>([]);
  const [profilesLoading, setProfilesLoading] = useState(true);
  const [profilesError, setProfilesError] = useState('');
  const [jobs, setJobs] = useState<StyleFitJob[]>([]);
  const [jobsLoading, setJobsLoading] = useState(true);
  const [jobsError, setJobsError] = useState('');
  const [stoppingJobs, setStoppingJobs] = useState<string[]>([]);
  const [digest, setDigest] = useState<{ prompt: string; hash: string } | null>(null);
  const [preferredProfileId, setPreferredProfileId] = useState<string | null>(null);
  const profileSequence = useRef(0);
  const jobSequence = useRef(0);
  const advanceProfileSequence = useCallback(() => ++profileSequence.current, []);
  const advanceJobSequence = useCallback(() => ++jobSequence.current, []);

  const refreshProfiles = useCallback(async () => {
    const sequence = advanceProfileSequence();
    setProfilesLoading(true);
    try {
      const next = await listStyleProfiles();
      if (profileSequence.current === sequence) {
        setProfiles(next);
        setProfilesError('');
      }
    } catch (error) {
      if (profileSequence.current === sequence) setProfilesError(localizeAppError(error));
    } finally {
      if (profileSequence.current === sequence) setProfilesLoading(false);
    }
  }, [advanceProfileSequence]);

  const refreshJobs = useCallback(async () => {
    const sequence = advanceJobSequence();
    try {
      const next = await listStyleFitJobs(workspaceId);
      if (jobSequence.current === sequence) {
        setJobs(next);
        setJobsError('');
      }
    } catch (error) {
      if (jobSequence.current === sequence) setJobsError(localizeAppError(error));
    } finally {
      if (jobSequence.current === sequence) setJobsLoading(false);
    }
  }, [advanceJobSequence, workspaceId]);

  const refreshRunningJob = useCallback(async (jobId: string) => {
    const sequence = advanceJobSequence();
    try {
      const job = await getStyleFitJob(workspaceId, jobId);
      if (jobSequence.current === sequence) {
        setJobs(current => [job, ...current.filter(item => item.id !== job.id)]);
        setJobsError('');
      }
    } catch (error) {
      if (jobSequence.current === sequence) {
        setJobsError(localizeAppError(error));
        await refreshJobs();
      }
    }
  }, [advanceJobSequence, refreshJobs, workspaceId]);

  useEffect(() => {
    void refreshProfiles();
    window.addEventListener('focus', refreshProfiles);
    return () => {
      advanceProfileSequence();
      window.removeEventListener('focus', refreshProfiles);
    };
  }, [advanceProfileSequence, refreshProfiles]);

  useEffect(() => {
    if (visible) void refreshProfiles();
  }, [prompt, refreshProfiles, visible]);

  const activeJobId = jobs.find(job => job.status === 'running')?.id;
  const active = Boolean(activeJobId);
  useEffect(() => {
    let disposed = false;
    let timer: number;
    const poll = async () => {
      if (activeJobId) await refreshRunningJob(activeJobId);
      else await refreshJobs();
      if (!disposed) timer = window.setTimeout(poll, activeJobId ? 1800 : visible ? 5000 : 7500);
    };
    void poll();
    window.addEventListener('focus', refreshJobs);
    return () => {
      disposed = true;
      advanceJobSequence();
      window.clearTimeout(timer);
      window.removeEventListener('focus', refreshJobs);
    };
  }, [activeJobId, advanceJobSequence, refreshJobs, refreshRunningJob, visible]);

  useEffect(() => {
    setStoppingJobs(current => {
      const pending = current.filter(id => jobs.some(job => job.id === id && job.status === 'running'));
      return pending.length === current.length ? current : pending;
    });
  }, [jobs]);

  useEffect(() => {
    if (!prompt.trim()) return;
    let disposed = false;
    void stylePromptDigest(prompt).then(hash => {
      if (!disposed) setDigest({ prompt, hash });
    }).catch(() => { if (!disposed) setDigest(null); });
    return () => { disposed = true; };
  }, [prompt]);

  const updateProfile = useCallback((profile: StyleProfileSummary) => {
    advanceProfileSequence();
    setProfilesLoading(false);
    setProfiles(current => [profile, ...current.filter(item => item.id !== profile.id)]);
  }, [advanceProfileSequence]);

  const updateFitJob = useCallback((job: StyleFitJob) => {
    advanceJobSequence();
    setJobsLoading(false);
    setJobsError('');
    setJobs(current => [job, ...current.filter(item => item.id !== job.id)]);
    return job;
  }, [advanceJobSequence]);

  const loadProfile = async (path: string) => {
    const profile = await importStyleProfile(path);
    updateProfile(profile);
    void refreshProfiles();
    return profile;
  };

  const saveCurrent = async (name: string) => {
    const profile = await saveCurrentStyleProfile(getProps, name);
    updateProfile(profile);
    return profile;
  };

  const apply = async (profileId: string) => {
    const result = await applyStyleProfile(getProps, profileId);
    if (result) setPreferredProfileId(profileId);
    void refreshProfiles();
    return result;
  };

  const remove = async (profileId: string) => {
    await removeStyleProfile(profileId);
    advanceProfileSequence();
    setProfilesLoading(false);
    setProfiles(current => current.filter(item => item.id !== profileId));
    setPreferredProfileId(current => current === profileId ? null : current);
  };

  const start = async (options: StyleFitStartOptions) => updateFitJob(await startStyleFit(getProps, options));
  const cancel = async (jobId: string) => {
    setStoppingJobs(current => current.includes(jobId) ? current : [...current, jobId]);
    try {
      return updateFitJob(await cancelStyleFit(workspaceId, jobId));
    } catch (error) {
      setStoppingJobs(current => current.filter(id => id !== jobId));
      throw error;
    }
  };
  const resume = async (jobId: string, rounds?: number, feedback?: string) =>
    updateFitJob(await continueStyleFit(getProps, jobId, rounds, feedback));
  const saveRound = async (jobId: string, roundId: string, name: string) => {
    const profile = await saveStyleFitProfile(workspaceId, jobId, roundId, name);
    updateProfile(profile);
    return profile;
  };

  const currentProfile = matchingStyleProfile(profiles, digest?.prompt === prompt ? digest.hash : null, preferredProfileId);
  const orderedJobs = useMemo(() => [...jobs].sort((left, right) => right.updatedAt - left.updatedAt), [jobs]);
  return {
    profiles, profilesLoading, profilesError, currentProfile, refreshProfiles, loadProfile, saveCurrent, apply, remove,
    jobs: orderedJobs, jobsLoading, jobsError, stoppingJobs, active, latestJob: preferredStyleFitJob(jobs), refreshJobs, start, cancel, resume, saveRound,
  };
}

export type StudioStyleToolState = ReturnType<typeof useStudioStyleTools>;

export function useStyleToolOperation() {
  const running = useRef(false);
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState('');
  const run = async (name: string, action: () => Promise<void>) => {
    if (running.current) return false;
    running.current = true;
    setPending(name);
    setError('');
    try {
      await action();
      return true;
    } catch (failure) {
      setError(localizeAppError(failure));
      return false;
    } finally {
      running.current = false;
      setPending(null);
    }
  };
  return { pending, error, run, clear: () => setError('') };
}
