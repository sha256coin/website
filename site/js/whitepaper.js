        // Matrix Terminal Easter Egg
        let terminalContentLoaded = false;

        async function openMatrixTerminal() {
            const terminal = document.getElementById('matrix-terminal');
            if (terminal) {
                terminal.classList.add('active');
                if (!terminalContentLoaded) {
                    await loadCoinSupply();
                    terminalContentLoaded = true;
                }
            }
        }

        function closeMatrixTerminal() {
            const terminal = document.getElementById('matrix-terminal');
            if (terminal) {
                terminal.classList.remove('active');
            }
        }

        async function loadCoinSupply() {
            const content = document.getElementById('terminal-content');
            if (!content) return;

            try {
                content.innerHTML = `
                    <div class="terminal-line">Initializing secure connection...</div>
                    <div class="terminal-line">Decrypting blockchain parameters...</div>
                    <div class="terminal-line">Accessing S256_SUPPLY.dat...</div>
                    <div class="terminal-line">Loading...</div>
                `;

                const response = await fetch('/static/COIN_SUPPLY.txt');
                const text = await response.text();

                setTimeout(() => {
                    displayTerminalContent(text);
                }, 1000);

            } catch (error) {
                content.innerHTML = `
                    <div class="terminal-line">ERROR: Unable to access COIN_SUPPLY.txt</div>
                    <div class="terminal-line">Connection failed: ${error.message}</div>
                    <div class="terminal-line"><span class="terminal-cursor"></span></div>
                `;
            }
        }

        function displayTerminalContent(text) {
            const content = document.getElementById('terminal-content');
            if (!content) return;

            const lines = text.split('\n');

            content.innerHTML = `
                <div class="terminal-line">Connection established...</div>
                <div class="terminal-line">Decryption complete.</div>
                <div class="terminal-line">Displaying: COIN_SUPPLY.txt</div>
                <div class="terminal-line">═══════════════════════════════════════════════════════════════════</div>
                <br>
            `;

            lines.forEach((line, index) => {
                setTimeout(() => {
                    const lineDiv = document.createElement('div');
                    lineDiv.className = 'terminal-line';
                    lineDiv.textContent = line;
                    lineDiv.style.animationDelay = '0s';
                    content.appendChild(lineDiv);
                    content.scrollTop = content.scrollHeight;
                }, index * 20);
            });

            setTimeout(() => {
                const cursorDiv = document.createElement('div');
                cursorDiv.className = 'terminal-line';
                cursorDiv.innerHTML = '<br><span class="terminal-cursor"></span>';
                content.appendChild(cursorDiv);
                content.scrollTop = content.scrollHeight;
            }, lines.length * 20 + 100);
        }

        // Event Listeners
        document.addEventListener('DOMContentLoaded', function() {
            const piSymbol = document.getElementById('pi-easter-egg');
            const terminalClose = document.getElementById('terminal-close');
            const matrixTerminal = document.getElementById('matrix-terminal');

            console.log(
                "%c S256 - Digital Platinum ",
                "background: linear-gradient(100deg, #2a3038 0%, #6b7482 45%, #2a3038 100%); color: white; font-size: 20px; padding: 10px;",
            );
            console.log(
                "%c Double the Work, Double the Value ",
                "color: #a85f00; font-size: 14px;",
            );

            if (piSymbol) {
                piSymbol.addEventListener('click', openMatrixTerminal);
                piSymbol.addEventListener('mouseenter', function() {
                    this.style.opacity = '1';
                    this.style.textShadow = '0 0 10px #a85f00, 0 0 20px #a85f00';
                    this.style.transform = 'scale(1.3)';
                });
                piSymbol.addEventListener('mouseleave', function() {
                    this.style.opacity = '0.35';
                    this.style.textShadow = 'none';
                    this.style.transform = 'scale(1)';
                });
            }

            if (terminalClose) {
                terminalClose.addEventListener('click', closeMatrixTerminal);
            }

            if (matrixTerminal) {
                matrixTerminal.addEventListener('click', (e) => {
                    if (e.target === matrixTerminal) {
                        closeMatrixTerminal();
                    }
                });
            }
        });
    
