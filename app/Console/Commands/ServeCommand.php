<?php

namespace App\Console\Commands;

use Illuminate\Foundation\Console\ServeCommand as BaseServeCommand;
use Illuminate\Support\Carbon;
use Illuminate\Support\Env;
use Symfony\Component\Console\Attribute\AsCommand;
use Symfony\Component\Console\Input\InputOption;
use Throwable;

/**
 * Pengganti `php artisan serve` bawaan Laravel yang tidak crash di Windows.
 *
 * Masalah di bawaan Laravel: server PHP menulis log "Accepted"/"Closing" ke STDERR,
 * sedangkan router Laravel (server.php) menulis log "URI:" ke STDOUT. ServeCommand
 * bawaan menggabungkan keduanya ke SATU buffer. Di Windows, Symfony Process membaca
 * kedua stream per potongan, sehingga potongan baris dari satu stream bisa tersambung
 * dengan baris dari stream lain. Baris yang terpotong (mis. "8:44:20 2026] 127.0.0.1:26951 Accepted")
 * membuat getDateFromLine() error "Undefined array key 1" dan seluruh server ikut mati.
 *
 * Perbaikan: buffer terpisah per stream, dan baris log yang tidak bisa dibaca
 * tidak lagi mematikan server.
 *
 * Default host/port: 0.0.0.0:8090 (bisa diakses PC lain di LAN), cukup ketik
 * `php artisan serve`. Bisa ditimpa lewat SERVER_HOST / SERVER_PORT di .env
 * atau opsi --host / --port.
 */
#[AsCommand(name: 'serve')]
class ServeCommand extends BaseServeCommand
{
    /**
     * Buffer output terpisah per stream ('out' / 'err').
     *
     * @var array<string, string>
     */
    protected $streamBuffers = [];

    protected function getOptions()
    {
        return [
            ['host', null, InputOption::VALUE_OPTIONAL, 'The host address to serve the application on', Env::get('SERVER_HOST', '0.0.0.0')],
            ['port', null, InputOption::VALUE_OPTIONAL, 'The port to serve the application on', Env::get('SERVER_PORT', '8090')],
            ['tries', null, InputOption::VALUE_OPTIONAL, 'The max number of ports to attempt to serve from', 10],
            ['no-reload', null, InputOption::VALUE_NONE, 'Do not reload the development server on .env file changes'],
        ];
    }

    protected function handleProcessOutput()
    {
        return function ($type, $buffer) {
            $this->streamBuffers[$type] = ($this->streamBuffers[$type] ?? '').$buffer;

            $this->outputBuffer = $this->streamBuffers[$type];

            try {
                $this->flushOutputBuffer();
            } catch (Throwable $e) {
                // Hanya tampilan log yang gagal; server PHP tetap jalan.
                $this->output->writeln('  <fg=yellow>Log server tidak terbaca: '.$e->getMessage().'</>');
            }

            $this->streamBuffers[$type] = $this->outputBuffer;
        };
    }

    protected function getDateFromLine($line)
    {
        $regex = ! windows_os() && is_int($this->phpServerWorkers)
            ? '/^\[\d+]\s\[([a-zA-Z0-9: ]+)\]/'
            : '/^\[([^\]]+)\]/';

        $line = str_replace('  ', ' ', $line);

        if (preg_match($regex, $line, $matches)) {
            try {
                return Carbon::createFromFormat('D M d H:i:s Y', $matches[1]);
            } catch (Throwable) {
                // Format tanggal tidak dikenal: pakai waktu sekarang.
            }
        }

        return Carbon::now();
    }
}
