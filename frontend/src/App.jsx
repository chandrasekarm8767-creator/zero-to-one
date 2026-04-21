// src/App.jsx
import { useState, useEffect, useRef } from 'react';
// NEW IMPORT: Import the image file from the assets folder
import fundsIndiaIcon from './assets/fundsindia-icon.png'; 
import './App.css';

function App() {
  const [file, setFile] = useState(null);
  const [isDeploying, setIsDeploying] = useState(false);
  const [phase, setPhase] = useState('IDLE'); // IDLE, UPLOADING, BUILDING, DEPLOYING, LIVE, FAILED
  const [logs, setLogs] = useState('');
  const [publicIp, setPublicIp] = useState(null);
  const [error, setError] = useState(null);
  
  const logsEndRef = useRef(null);

  // Auto-scroll logs to the bottom
  useEffect(() => {
    if (logsEndRef.current) {
      logsEndRef.current.scrollIntoView({ behavior: 'smooth' });
    }
  }, [logs]);

  const handleFileChange = (e) => {
    const selectedFile = e.target.files[0];
    if (selectedFile) {
      const ext = selectedFile.name.split('.').pop().toLowerCase();
      if (ext === 'zip' || ext === 'jar') {
        setFile(selectedFile);
        setError(null);
      } else {
        setFile(null);
        setError('Please upload a valid .zip or .jar file.');
      }
    }
  };

  const startDeployment = async () => {
    if (!file) return;

    setIsDeploying(true);
    setPhase('UPLOADING');
    setError(null);
    setLogs('Initializing deployment pipeline...\n');
    setPublicIp(null);

    const formData = new FormData();
    formData.append('file', file);

    try {
      // 1. Trigger the Deployment
      const deployRes = await fetch('http://localhost:3001/deploy', {
        method: 'POST',
        body: formData,
      });
      
      // Check for success or specific errors from backend
      if (!deployRes.ok) {
        const errorData = await deployRes.json();
        throw new Error(errorData.message || 'Deployment failed to start');
      }

      const deployData = await deployRes.json();
      if (deployData.status !== 'success') {
         throw new Error(deployData.message || 'Deployment failed to start');
      }

      setPhase('BUILDING');
      pollPipeline(deployData.awsBuildId, deployData.deploymentId);

    } catch (err) {
      // Handles the network failure if backend is stopped
      setError(err.message === 'Failed to fetch' ? 'FAILED TO REACH BACKEND: Make sure your server is running on localhost:3001' : err.message);
      setPhase('FAILED');
      setIsDeploying(false);
    }
  };

  const pollPipeline = (awsBuildId, deploymentId) => {
    const interval = setInterval(async () => {
      try {
        // Fetch real-time logs
        const logRes = await fetch(`http://localhost:3001/logs/${deploymentId}`);
        const logData = await logRes.json();
        if (logData.success) {
          setLogs(logData.logs);
        }

        // Fetch CodeBuild Status
        const statusRes = await fetch(`http://localhost:3001/status/${awsBuildId}`);
        const statusData = await statusRes.json();

        if (statusData.status === 'FAILED') {
          clearInterval(interval);
          setPhase('FAILED');
          setIsDeploying(false);
          return;
        }

        // If Build Succeeded, check EC2 / Health Status
        if (statusData.status === 'SUCCEEDED') {
          setPhase('DEPLOYING');
          
          const ec2Res = await fetch(`http://localhost:3001/deployment/${deploymentId}`);
          const ec2Data = await ec2Res.json();

          if (ec2Data.status === 'running' && ec2Data.publicIP) {
            clearInterval(interval);
            setPhase('LIVE');
            setPublicIp(ec2Data.publicIP);
            setIsDeploying(false);
          }
        }
      } catch (err) {
        console.error("Polling error:", err);
      }
    }, 3000); // Poll every 3 seconds
  };

  return (
    <div className="app-container">
      <header className="fi-header">
        <div className="logo-container">
          {/* REPLACE: Removed the span emoji and added an img tag */}
          <img src={fundsIndiaIcon} alt="FundsIndia Logo" className="logo-icon-image" />
          <h1>
            <span className="fundsindia-brand">FundsIndia</span>{' '}
            <span className="highlight">CloudOps</span>
          </h1>
        </div>
        <p className="subtitle">Automated Artifact Deployment System</p>
      </header>

      <main className="main-content">
        <div className="control-panel">
          <div className="upload-section">
            <label className="file-drop-area">
              <span className="drop-icon">📦</span>
              <span className="drop-text">
                {file ? file.name : 'Select a .zip or .jar artifact'}
              </span>
              <input 
                type="file" 
                accept=".zip,.jar" 
                onChange={handleFileChange} 
                disabled={isDeploying}
              />
            </label>
            {error && <div className="error-message">{error}</div>}
            
            <button 
              className={`deploy-btn ${isDeploying || !file ? 'disabled' : ''}`}
              onClick={startDeployment}
              disabled={isDeploying || !file}
            >
              {isDeploying ? 'Pipeline Running...' : 'Deploy to AWS'}
            </button>
          </div>

          <div className="status-tracker">
            <h3>Pipeline Status</h3>
            <ul className="phase-list">
              <li className={phase === 'IDLE' ? 'active' : phase !== 'IDLE' ? 'completed' : ''}>
                Idle / Ready
              </li>
              <li className={phase === 'UPLOADING' ? 'active' : phase === 'BUILDING' || phase === 'DEPLOYING' || phase === 'LIVE' ? 'completed' : ''}>
                Uploading to S3
              </li>
              <li className={phase === 'BUILDING' ? 'active' : phase === 'DEPLOYING' || phase === 'LIVE' ? 'completed' : ''}>
                Building Container
              </li>
              <li className={phase === 'DEPLOYING' ? 'active' : phase === 'LIVE' ? 'completed' : ''}>
                Provisioning EC2 & Health Check
              </li>
            </ul>
          </div>
        </div>

        <div className="terminal-section">
          <div className="terminal-header">
            <span className="dot red"></span>
            <span className="dot yellow"></span>
            <span className="dot green"></span>
            <span className="terminal-title">build-logs.sh</span>
          </div>
          <div className="terminal-window">
            <pre>{logs || 'Awaiting deployment trigger...'}</pre>
            <div ref={logsEndRef} />
          </div>
        </div>
      </main>

      {publicIp && phase === 'LIVE' && (
        <div className="success-modal">
          <div className="success-content">
            <span className="success-icon">🌐</span>
            <h2>Deployment Successful</h2>
            <p>Your application is now live and accepting traffic at:</p>
            <a href={`http://${publicIp}`} target="_blank" rel="noopener noreferrer" className="ip-link">
              http://{publicIp}
            </a>
            <button className="close-btn" onClick={() => setPublicIp(null)}>Close</button>
          </div>
        </div>
      )}
    </div>
  );
}

export default App;